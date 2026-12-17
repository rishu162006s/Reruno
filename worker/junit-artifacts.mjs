import crypto from "node:crypto";
import yauzl from "yauzl";
import { parseJunitXml } from "./junit-parser.mjs";

const API_VERSION = "2022-11-28";
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_XML_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_XML_BYTES = 30 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5_000;
const MAX_XML_FILES = 100;
const MAX_WORKFLOW_TEST_CASES = 100_000;
const MAX_ARTIFACTS_PER_RUN = 1_000;

class InvalidArtifactArchiveError extends Error {}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": API_VERSION,
    "User-Agent": "Reruno-GitHub-App",
  };
}

async function githubJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, { headers: githubHeaders(token) });
  if (!response.ok) {
    const error = new Error(`GitHub artifact request returned ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return response;
}

function nextPage(linkHeader, currentUrl, apiOrigin) {
  if (!linkHeader) return null;
  const nextLink = linkHeader.split(",").find((part) => part.includes('rel="next"'));
  const match = nextLink?.match(/<([^>]+)>/);
  if (!match) return null;
  const url = new URL(match[1]);
  if (url.origin !== apiOrigin) {
    throw new Error("GitHub artifact pagination returned an unexpected host.");
  }
  return url;
}

async function listArtifacts({ metadata, token, apiBase, fetchImpl }) {
  const [owner, repository] = metadata.repository.fullName.split("/");
  const url = new URL(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/runs/${metadata.run.id}/artifacts?per_page=100`,
    apiBase,
  );
  const artifacts = [];
  let pageUrl = url;
  while (pageUrl) {
    const response = await githubJson(pageUrl, token, fetchImpl);
    const body = await response.json();
    if (!Array.isArray(body.artifacts)) {
      throw new Error("GitHub returned an unexpected workflow artifact response.");
    }
    artifacts.push(...body.artifacts);
    if (artifacts.length > MAX_ARTIFACTS_PER_RUN) {
      throw new Error(`Workflow run exceeds the ${MAX_ARTIFACTS_PER_RUN} artifact limit.`);
    }
    pageUrl = nextPage(response.headers.get("link"), pageUrl, url.origin);
  }
  return artifacts;
}

function openZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, {
      lazyEntries: true,
      validateEntrySizes: true,
      decodeStrings: true,
    }, (error, zipFile) => {
      if (error) reject(new InvalidArtifactArchiveError("Workflow artifact is not a valid ZIP archive."));
      else resolve(zipFile);
    });
  });
}

async function extractXmlEntries(buffer) {
  const zipFile = await openZip(buffer);
  return new Promise((resolve, reject) => {
    const documents = [];
    let entryCount = 0;
    let totalXmlBytes = 0;
    let settled = false;

    function fail(error) {
      if (settled) return;
      settled = true;
      zipFile.close();
      reject(error instanceof InvalidArtifactArchiveError
        ? error
        : new InvalidArtifactArchiveError("Could not read workflow artifact ZIP."));
    }

    zipFile.on("error", fail);
    zipFile.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(documents);
    });
    zipFile.on("entry", (entry) => {
      entryCount += 1;
      if (entryCount > MAX_ZIP_ENTRIES) {
        fail(new InvalidArtifactArchiveError("Workflow artifact has too many ZIP entries."));
        return;
      }
      if (entry.fileName.endsWith("/") || !/\.xml$/i.test(entry.fileName)) {
        zipFile.readEntry();
        return;
      }
      if (documents.length >= MAX_XML_FILES ||
          entry.uncompressedSize > MAX_XML_FILE_BYTES ||
          totalXmlBytes + entry.uncompressedSize > MAX_TOTAL_XML_BYTES) {
        fail(new InvalidArtifactArchiveError("Workflow artifact exceeds the JUnit XML size limits."));
        return;
      }

      zipFile.openReadStream(entry, (error, stream) => {
        if (error) {
          fail(error);
          return;
        }
        const chunks = [];
        let size = 0;
        stream.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_XML_FILE_BYTES || totalXmlBytes + size > MAX_TOTAL_XML_BYTES) {
            stream.destroy(new Error("XML entry exceeds the configured size limit."));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", fail);
        stream.on("end", () => {
          if (settled) return;
          totalXmlBytes += size;
          documents.push({
            fileName: entry.fileName,
            xmlContent: Buffer.concat(chunks).toString("utf8"),
          });
          zipFile.readEntry();
        });
      });
    });
    zipFile.readEntry();
  });
}

async function readLimitedBody(response, limit) {
  if (!response.body) throw new Error("GitHub returned an empty workflow artifact.");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new InvalidArtifactArchiveError("Workflow artifact exceeds the download size limit.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

async function downloadArtifact({ artifact, metadata, token, apiBase, fetchImpl }) {
  const [owner, repository] = metadata.repository.fullName.split("/");
  const url = new URL(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/artifacts/${artifact.id}/zip`,
    apiBase,
  );
  const response = await fetchImpl(url, { headers: githubHeaders(token) });
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) {
    const error = new Error(`GitHub artifact download returned ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return readLimitedBody(response, MAX_ARCHIVE_BYTES);
}

export async function downloadJunitReports({
  metadata,
  token,
  fetchImpl = globalThis.fetch,
  apiBase = "https://api.github.com",
  logger = console,
}) {
  const artifacts = await listArtifacts({ metadata, token, apiBase, fetchImpl });
  const reports = [];
  const seenDigests = new Set();
  let xmlCandidates = 0;
  let invalidItems = 0;
  let archiveBytes = 0;
  let artifactsScanned = 0;
  let testCasesStored = 0;

  for (const artifact of artifacts) {
    if (artifact.expired || !Number.isSafeInteger(artifact.id) || artifact.id <= 0) continue;
    if (!Number.isSafeInteger(artifact.size_in_bytes) ||
        artifact.size_in_bytes < 0 ||
        artifact.size_in_bytes > MAX_ARCHIVE_BYTES ||
        archiveBytes + artifact.size_in_bytes > MAX_TOTAL_ARCHIVE_BYTES) {
      invalidItems += 1;
      logger.warn(JSON.stringify({
        message: "workflow_artifact_skipped",
        deliveryId: metadata.deliveryId,
        artifactId: artifact.id,
        reason: "artifact_size_limit",
      }));
      continue;
    }

    const archive = await downloadArtifact({ artifact, metadata, token, apiBase, fetchImpl });
    if (!archive) continue;
    if (archiveBytes + archive.length > MAX_TOTAL_ARCHIVE_BYTES) {
      invalidItems += 1;
      logger.warn(JSON.stringify({
        message: "workflow_artifact_skipped",
        deliveryId: metadata.deliveryId,
        artifactId: artifact.id,
        reason: "total_artifact_size_limit",
      }));
      continue;
    }
    archiveBytes += archive.length;
    artifactsScanned += 1;

    let documents;
    try {
      documents = await extractXmlEntries(archive);
    } catch (error) {
      invalidItems += 1;
      logger.warn(JSON.stringify({
        message: "workflow_artifact_skipped",
        deliveryId: metadata.deliveryId,
        artifactId: artifact.id,
        reason: error.message,
      }));
      continue;
    }

    for (const document of documents) {
      xmlCandidates += 1;
      try {
        const parsed = parseJunitXml(document.xmlContent);
        if (!parsed.isJunit) continue;
        if (testCasesStored + parsed.testCases.length > MAX_WORKFLOW_TEST_CASES) {
          invalidItems += 1;
          logger.warn(JSON.stringify({
            message: "junit_xml_skipped",
            deliveryId: metadata.deliveryId,
            artifactId: artifact.id,
            fileName: document.fileName,
            reason: "workflow_test_case_limit",
          }));
          continue;
        }
        const sha256 = crypto.createHash("sha256").update(document.xmlContent).digest("hex");
        if (seenDigests.has(sha256)) continue;
        seenDigests.add(sha256);
        testCasesStored += parsed.testCases.length;
        reports.push({
          artifactId: artifact.id,
          artifactName: artifact.name,
          fileName: document.fileName,
          xmlContent: document.xmlContent,
          sha256,
          testCases: parsed.testCases,
          summary: parsed.summary,
        });
      } catch (error) {
        invalidItems += 1;
        logger.warn(JSON.stringify({
          message: "junit_xml_skipped",
          deliveryId: metadata.deliveryId,
          artifactId: artifact.id,
          fileName: document.fileName,
          reason: error.message,
        }));
      }
    }
  }

  return {
    reports,
    reportStatus: reports.length ? "available" : invalidItems ? "invalid" : "missing",
    artifactsScanned,
    xmlCandidates,
  };
}
