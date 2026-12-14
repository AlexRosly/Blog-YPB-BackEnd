const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { MAX_UPLOADS, MAX_INLINE } = require("./existingArticleMedia");

// A batch is local to this API's private upload volume. Its opaque receipt
// is usable once, for a single article and revision, across Node workers.
const ttl = 30 * 60 * 1000;
const randomToken = () => randomBytes(32).toString("hex");
const tokenPattern = /^[a-f0-9]{64}$/;
const invalid = () => Object.assign(new Error("Invalid article photo batch."), { status: 400 });
const expired = () => Object.assign(new Error("A temporary photo batch is unavailable. Your draft is still here. Save again."), { status: 410 });

function createBatchStore(root, now = Date.now) {
  function pending(id, revision, token) {
    const key = createHash("sha256").update(JSON.stringify([id, revision, token])).digest("hex");
    return path.join(root, "pending-" + key);
  }

  async function stage(id, revision, files) {
    if (files.length !== MAX_UPLOADS) throw invalid();
    const token = randomToken();
    const folder = pending(id, revision, token);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.mkdir(folder, { mode: 0o700 });
    try {
      for (const [i, file] of files.entries()) {
        await fs.rename(file.path, path.join(folder, String(i)));
      }
      return token;
    } catch (error) {
      await fs.rm(folder, { recursive: true, force: true });
      throw error;
    }
  }

  async function claim(id, revision, tokens, finalFiles) {
    if (!Array.isArray(tokens) || !tokens.length || !finalFiles.length || finalFiles.length > MAX_UPLOADS ||
        tokens.length * MAX_UPLOADS + finalFiles.length > MAX_INLINE ||
        tokens.some(t => typeof t !== "string" || !tokenPattern.test(t)) || new Set(tokens).size !== tokens.length) {
      throw invalid();
    }
    const folders = [];
    const files = [];
    const release = () => Promise.all(folders.map(dir => fs.rm(dir, { recursive: true, force: true }).catch(() => {})));
    try {
      for (const token of tokens) {
        const source = pending(id, revision, token);
        const folder = path.join(root, "claimed-" + randomToken());
        const { mtimeMs } = await fs.stat(source);
        if (now() - mtimeMs >= ttl) throw expired();
        // Atomic rename prevents two in-flight saves consuming the same files.
        await fs.rename(source, folder);
        folders.push(folder);
        for (let i = 0; i < MAX_UPLOADS; i++) files.push({ path: path.join(folder, String(i)) });
      }
      return { files: files.concat(finalFiles), release };
    } catch (error) {
      await release();
      throw error.code === "ENOENT" ? expired() : error;
    }
  }

  // Clean interrupted requests and abandoned drafts, including after restart.
  async function sweep() {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^(pending|claimed)-[a-f0-9]{64}$/.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      const stat = await fs.stat(dir).catch(() => null);
      const lifetime = entry.name.startsWith("claimed-") ? 2 * ttl : ttl;
      if (stat && now() - stat.mtimeMs >= lifetime) await fs.rm(dir, { recursive: true, force: true });
    }
  }
  return { stage, claim, sweep };
}

const batches = createBatchStore(path.join(__dirname, "../temp/.article-batches"));
function startCleanup() {
  const clean = () => batches.sweep().catch(() => console.error("Unable to clean temporary article photo batches."));
  clean();
  setInterval(clean, 5 * 60 * 1000).unref();
}

module.exports = { batches, createBatchStore, startCleanup };
