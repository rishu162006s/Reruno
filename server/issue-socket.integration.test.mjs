import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import session from "express-session";
import { createClient } from "redis";
import { io as createSocketClient } from "socket.io-client";
import { test } from "node:test";
import { createIssueSocketServer } from "./issue-socket.mjs";
import { ISSUE_EVENTS_CHANNEL } from "./github-issue.mjs";

const redisUrl = process.env.REDIS_URL;

test("authenticated Socket.IO dashboard receives issue events through Redis Pub/Sub", {
  skip: !redisUrl,
}, async () => {
  const web = express();
  const sessionMiddleware = session({
    secret: "socket-test-session-secret-that-is-long-enough",
    resave: false,
    saveUninitialized: false,
  });
  web.use(sessionMiddleware);
  web.get("/login", (req, res) => {
    req.session.githubUser = { id: 446, login: "test-user" };
    res.status(204).end();
  });
  const httpServer = createServer(web);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const publisher = createClient({ url: redisUrl });
  const subscriber = createClient({ url: redisUrl });
  let sockets;
  let client;
  try {
    await Promise.all([publisher.connect(), subscriber.connect()]);
    sockets = createIssueSocketServer({ httpServer, sessionMiddleware, redisSubscriber: subscriber });
    await sockets.ready;
    const login = await fetch(`${baseUrl}/login`);
    const cookie = login.headers.get("set-cookie");
    assert.ok(cookie);

    client = createSocketClient(baseUrl, {
      path: "/socket.io",
      extraHeaders: { Cookie: cookie },
      reconnection: false,
      timeout: 3000,
    });
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("connect_error", reject);
    });

    const received = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for the issue status event.")), 3000);
      client.once("investigation:issue-status", (event) => {
        clearTimeout(timeout);
        resolve(event);
      });
    });
    const event = {
      type: "investigation.issue.status",
      status: "created",
      userId: 446,
      packetId: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
      repositoryFullName: "acme/service",
      issueNumber: 21,
      issueUrl: "https://github.com/acme/service/issues/21",
      issueHash: "a".repeat(64),
      message: "Created GitHub issue #21.",
    };
    await publisher.publish(ISSUE_EVENTS_CHANNEL, JSON.stringify(event));
    assert.deepEqual(await received, event);

    client.disconnect();
    client = createSocketClient(baseUrl, { path: "/socket.io", reconnection: false, timeout: 3000 });
    const authError = new Promise((resolve, reject) => {
      client.once("connect_error", resolve);
      client.once("connect", () => reject(new Error("Unauthenticated socket unexpectedly connected.")));
    });
    const error = await authError;
    assert.match(error.message, /authentication/i);
  } finally {
    client?.disconnect();
    if (sockets) await new Promise((resolve) => sockets.io.close(resolve));
    else await new Promise((resolve) => httpServer.close(resolve));
    await Promise.all([publisher.quit(), subscriber.quit()]);
  }
});
