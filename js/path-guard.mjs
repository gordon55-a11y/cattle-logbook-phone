export const LIVE_PATH = "/Cattle Logbook/cattle-logbook-data.json";
export const PRACTICE_PATH = "/Cattle Logbook/phone-practice/cattle-logbook-data.json";
export const BOOK_PATH = LIVE_PATH;

const GRAPH_ROOT = "https://graph.microsoft.com/v1.0/me/drive/root:";
const GRAPH_PATH_PREFIX = "/v1.0/me/drive/root:/";

export class PracticeOnlyError extends Error {
  constructor(message) {
    super(message);
    this.name = "PracticeOnlyError";
  }
}

export function normalizeDrivePath(input) {
  let text = String(input || "").trim();
  for (let i = 0; i < 2; i += 1) {
    try {
      const decoded = decodeURIComponent(text);
      if (decoded === text) break;
      text = decoded;
    } catch {
      break;
    }
  }
  text = text.replace(/\\/g, "/");
  const parts = [];
  for (const part of text.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function storeNameForPath(input = BOOK_PATH) {
  const path = normalizeDrivePath(input);
  if (path.toLowerCase() === LIVE_PATH.toLowerCase()) return "cattle-phone-live";
  if (path.toLowerCase() === PRACTICE_PATH.toLowerCase()) return "cattle-phone-practice";
  throw new PracticeOnlyError("This phone only opens the configured herd file.");
}

export function assertBookFile(input) {
  const path = normalizeDrivePath(input);
  if (path.toLowerCase() !== BOOK_PATH.toLowerCase()) {
    throw new PracticeOnlyError(
      BOOK_PATH === LIVE_PATH ? "This phone only opens the live book." : "This phone only opens the practice copy."
    );
  }
  return BOOK_PATH;
}

function encodePath(path) {
  return path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

export function bookItemUrl() {
  return `${GRAPH_ROOT}/${encodePath(assertBookFile(BOOK_PATH))}`;
}

export function bookContentUrl() {
  return `${bookItemUrl()}:/content`;
}

export function assertGraphUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new PracticeOnlyError("Unexpected address.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "graph.microsoft.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new PracticeOnlyError("Unexpected address.");
  }
  if (!parsed.pathname.startsWith(GRAPH_PATH_PREFIX)) {
    throw new PracticeOnlyError("Unexpected address.");
  }
  const rest = parsed.pathname.slice(GRAPH_PATH_PREFIX.length);
  const actionAt = rest.indexOf(":/");
  const pathPart = actionAt >= 0 ? rest.slice(0, actionAt) : rest;
  const suffix = actionAt >= 0 ? rest.slice(actionAt) : "";
  if (suffix !== "" && suffix !== ":/content") {
    throw new PracticeOnlyError("Unexpected address.");
  }
  assertBookFile(`/${pathPart}`);
  return String(url);
}
