import { Server } from "socket.io";
import { ISSUE_EVENTS_CHANNEL } from "./github-issue.mjs";

export function createIssueSocketServer({
  httpServer,
  sessionMiddleware,
  redisSubscriber,
  logger = console,
} = {}) {
  if (!httpServer || typeof sessionMiddleware !== "function" ||
      !redisSubscriber || typeof redisSubscriber.subscribe !== "function") {
    throw new Error("HTTP, shared session middleware, and Redis Pub/Sub are required for issue updates.");
  }
  const io = new Server(httpServer, { path: "/socket.io" });
  io.engine.use(sessionMiddleware);
  io.use((socket, next) => {
    const user = socket.request.session?.githubUser;
    if (!Number.isSafeInteger(user?.id)) return next(new Error("GitHub authentication is required."));
    socket.data.userId = user.id;
    next();
  });
  io.on("connection", (socket) => {
    socket.join(`user:${socket.data.userId}`);
  });

  const ready = redisSubscriber.subscribe(ISSUE_EVENTS_CHANNEL, (message) => {
    let event;
    try {
      event = JSON.parse(message);
    } catch {
      logger.error(JSON.stringify({ message: "invalid_investigation_issue_event" }));
      return;
    }
    if (event?.type !== "investigation.issue.status" || !Number.isSafeInteger(event.userId)) return;
    io.to(`user:${event.userId}`).emit("investigation:issue-status", event);
  });

  return { io, ready };
}
