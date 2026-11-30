const path = process.getBuiltinModule("path");
const { createRequire } = process.getBuiltinModule("module");

const TRIPLES = {
  "linux-arm64": ["aarch64-unknown-linux-musl", "aarch64-unknown-linux-gnu"],
  "linux-x64": ["x86_64-unknown-linux-musl", "x86_64-unknown-linux-gnu"],
  "darwin-arm64": ["aarch64-apple-darwin"],
  "darwin-x64": ["x86_64-apple-darwin"],
};

function artifactDirectory() {
  if (process.env.BINJE_NATIVE_DECRYPTOR_DIR) return process.env.BINJE_NATIVE_DECRYPTOR_DIR;
  return path.join(process.cwd(), "native", "decryptor", "artifacts");
}

function musl() {
  const report = typeof process.report?.getReport === "function" ? process.report.getReport() : undefined;
  return !report?.header?.glibcVersion;
}

function artifactNames(engine) {
  const platform = `${process.platform}-${process.arch}`;
  const triples = TRIPLES[platform];
  if (!triples) return [];
  const wanted = musl() ? triples : [...triples].reverse();
  return wanted.map((triple) => `decryptor${engine ? `-${engine}` : ""}.${triple}.node`);
}

function load(engine) {
  const requireArtifact = createRequire(path.join(process.cwd(), "package.json"));
  const directories = [artifactDirectory(), path.join(__dirname, "artifacts")];
  for (const name of artifactNames(engine)) {
    for (const directory of directories) {
      try {
        return requireArtifact(path.join(directory, name));
      } catch {
        // Try the next artifact or directory.
      }
    }
  }
  return undefined;
}

const native = load(process.env.BINJE_NATIVE_DECRYPTOR_ENGINE) ?? load();

module.exports = native
  ? {
      available: true,
      engineName: native.engineName,
      configure: native.configure,
      compileModule: native.compileModule,
      decrypt: native.decrypt,
    }
  : {
      available: false,
      engineName: () => "worker",
      configure: () => undefined,
      compileModule: () => {
        throw new Error("Native decryptor is not available.");
      },
      decrypt: () => {
        throw new Error("Native decryptor is not available.");
      },
    };
