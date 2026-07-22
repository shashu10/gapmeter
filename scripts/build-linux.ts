#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const ELF_MACHINE_X86_64 = 62 as const;
export const ELF_MACHINE_AARCH64 = 183 as const;
export const UV_VERSION = "0.9.28" as const;

export const LINUX_BUILDS = [
  {
    target: "bun-linux-x64",
    outputDirectoryName: "linux-x64",
    architecture: "x86_64",
    elfMachine: ELF_MACHINE_X86_64,
    elfMachineName: "x86-64",
    uvTarget: "x86_64-unknown-linux-gnu",
    uvArchiveSha256: "66ad1822dd9cf96694b95c24f25bc05cff417a65351464da01682a91796d1f2b",
  },
  {
    target: "bun-linux-arm64",
    outputDirectoryName: "linux-arm64",
    architecture: "aarch64",
    elfMachine: ELF_MACHINE_AARCH64,
    elfMachineName: "AArch64",
    uvTarget: "aarch64-unknown-linux-gnu",
    uvArchiveSha256: "382c342735ff29f8ba4574d88e39bca798bcbac50bff6742710ca9cd8143e7d2",
  },
] as const;

export type LinuxBuild = (typeof LINUX_BUILDS)[number];
export type LinuxTarget = LinuxBuild["target"];
export type LinuxArchitecture = LinuxBuild["architecture"];

// Preserve the original x86-64 exports for callers that package for an x86-64
// Harbor worker explicitly. The default build command now emits both targets.
export const LINUX_TARGET = LINUX_BUILDS[0].target;

const repositoryRoot = resolve(import.meta.dir, "..");

export interface LinuxBuildManifest {
  schemaVersion: 1;
  artifact: "gapmeter";
  sha256: string;
  target: LinuxTarget;
  platform: "linux";
  architecture: LinuxArchitecture;
  libc: "glibc";
  bunVersion: string;
  packageVersion: string;
  git: {
    commit: string;
    tree: string;
    dirty: boolean;
  };
}

export interface LinuxBuildPaths {
  outputDirectory: string;
  artifactPath: string;
  manifestPath: string;
  uvArtifactPath: string;
  uvManifestPath: string;
}

export function linuxBuildPaths(build: LinuxBuild): LinuxBuildPaths {
  const outputDirectory = resolve(repositoryRoot, "dist", build.outputDirectoryName);
  return {
    outputDirectory,
    artifactPath: resolve(outputDirectory, "gapmeter"),
    manifestPath: resolve(outputDirectory, "manifest.json"),
    uvArtifactPath: resolve(outputDirectory, "uv"),
    uvManifestPath: resolve(outputDirectory, "uv-manifest.json"),
  };
}

export const linuxArtifactPath = linuxBuildPaths(LINUX_BUILDS[0]).artifactPath;
export const linuxManifestPath = linuxBuildPaths(LINUX_BUILDS[0]).manifestPath;
export const linuxArm64ArtifactPath = linuxBuildPaths(LINUX_BUILDS[1]).artifactPath;
export const linuxArm64ManifestPath = linuxBuildPaths(LINUX_BUILDS[1]).manifestPath;

export interface UvBuildManifest {
  schemaVersion: 1;
  artifact: "uv";
  version: typeof UV_VERSION;
  sha256: string;
  platform: "linux";
  architecture: LinuxArchitecture;
  libc: "glibc";
  target: LinuxBuild["uvTarget"];
  source: {
    url: string;
    archiveSha256: string;
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function assertLinuxElf(bytes: Uint8Array, build: LinuxBuild): void {
  assert(bytes.byteLength >= 20, "artifact is too short to contain an ELF header");
  assert(
    bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46,
    "artifact is not an ELF executable",
  );
  assert(bytes[4] === 2, "artifact is not a 64-bit ELF executable");
  assert(bytes[5] === 1, "artifact is not a little-endian ELF executable");

  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert(
    header.getUint16(18, true) === build.elfMachine,
    `artifact ELF machine is not ${build.elfMachineName}`,
  );
}

export function assertLinuxX64Elf(bytes: Uint8Array): void {
  assertLinuxElf(bytes, LINUX_BUILDS[0]);
}

export function assertLinuxArm64Elf(bytes: Uint8Array): void {
  assertLinuxElf(bytes, LINUX_BUILDS[1]);
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function uvArchiveUrl(build: LinuxBuild): string {
  return `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${build.uvTarget}.tar.gz`;
}

async function gitOutput(...args: string[]): Promise<string> {
  const process = Bun.spawn(["git", ...args], {
    cwd: repositoryRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`);
  }
  return stdout.trim();
}

async function packageVersion(): Promise<string> {
  const packageJson = JSON.parse(await readFile(resolve(repositoryRoot, "package.json"), "utf8")) as {
    version?: unknown;
  };
  assert(typeof packageJson.version === "string", "package.json does not contain a version");
  return packageJson.version;
}

async function createManifest(
  build: LinuxBuild,
  artifact: Uint8Array,
): Promise<LinuxBuildManifest> {
  const [version, commit, tree, status] = await Promise.all([
    packageVersion(),
    gitOutput("rev-parse", "HEAD"),
    gitOutput("rev-parse", "HEAD^{tree}"),
    gitOutput("status", "--porcelain=v1", "--untracked-files=normal"),
  ]);

  return {
    schemaVersion: 1,
    artifact: "gapmeter",
    sha256: sha256(artifact),
    target: build.target,
    platform: "linux",
    architecture: build.architecture,
    libc: "glibc",
    bunVersion: Bun.version,
    packageVersion: version,
    git: {
      commit,
      tree,
      dirty: status.length > 0,
    },
  };
}

export function assertLinuxBuildManifest(
  value: unknown,
  build: LinuxBuild,
): asserts value is LinuxBuildManifest {
  assert(typeof value === "object" && value !== null, "manifest must be an object");
  const manifest = value as Partial<LinuxBuildManifest>;
  assert(manifest.schemaVersion === 1, "manifest schema version is unsupported");
  assert(manifest.artifact === "gapmeter", "manifest artifact is not gapmeter");
  assert(manifest.target === build.target, `manifest target is not ${build.target}`);
  assert(manifest.platform === "linux", "manifest platform is not linux");
  assert(
    manifest.architecture === build.architecture,
    `manifest architecture is not ${build.architecture}`,
  );
  assert(manifest.libc === "glibc", "manifest libc is not glibc");
  assert(
    typeof manifest.sha256 === "string" && /^[a-f0-9]{64}$/.test(manifest.sha256),
    "manifest sha256 is invalid",
  );
  assert(
    typeof manifest.bunVersion === "string" && manifest.bunVersion.length > 0,
    "manifest Bun version is missing",
  );
  assert(
    typeof manifest.packageVersion === "string" && manifest.packageVersion.length > 0,
    "manifest package version is missing",
  );
  assert(typeof manifest.git === "object" && manifest.git !== null, "manifest git metadata is missing");
  assert(
    typeof manifest.git.commit === "string" && /^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(manifest.git.commit),
    "manifest git commit is invalid",
  );
  assert(
    typeof manifest.git.tree === "string" && /^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(manifest.git.tree),
    "manifest git tree is invalid",
  );
  assert(typeof manifest.git.dirty === "boolean", "manifest git dirty status is missing");
}

export async function verifyLinuxArtifact(
  build: LinuxBuild = LINUX_BUILDS[0],
): Promise<LinuxBuildManifest> {
  const paths = linuxBuildPaths(build);
  const [artifactBuffer, manifestText] = await Promise.all([
    readFile(paths.artifactPath),
    readFile(paths.manifestPath, "utf8"),
  ]);
  const artifact = new Uint8Array(
    artifactBuffer.buffer,
    artifactBuffer.byteOffset,
    artifactBuffer.byteLength,
  );
  assertLinuxElf(artifact, build);

  const manifest: unknown = JSON.parse(manifestText);
  assertLinuxBuildManifest(manifest, build);
  assert(sha256(artifact) === manifest.sha256, "artifact sha256 does not match manifest");
  return manifest;
}

export function assertUvBuildManifest(
  value: unknown,
  build: LinuxBuild,
): asserts value is UvBuildManifest {
  assert(typeof value === "object" && value !== null, "uv manifest must be an object");
  const manifest = value as Partial<UvBuildManifest>;
  assert(manifest.schemaVersion === 1, "uv manifest schema version is unsupported");
  assert(manifest.artifact === "uv", "uv manifest artifact is not uv");
  assert(manifest.version === UV_VERSION, `uv manifest version is not ${UV_VERSION}`);
  assert(manifest.platform === "linux", "uv manifest platform is not linux");
  assert(
    manifest.architecture === build.architecture,
    `uv manifest architecture is not ${build.architecture}`,
  );
  assert(manifest.libc === "glibc", "uv manifest libc is not glibc");
  assert(manifest.target === build.uvTarget, `uv manifest target is not ${build.uvTarget}`);
  assert(
    typeof manifest.sha256 === "string" && /^[a-f0-9]{64}$/.test(manifest.sha256),
    "uv manifest sha256 is invalid",
  );
  assert(
    typeof manifest.source === "object" && manifest.source !== null,
    "uv manifest source provenance is missing",
  );
  assert(manifest.source.url === uvArchiveUrl(build), "uv manifest source URL is invalid");
  assert(
    manifest.source.archiveSha256 === build.uvArchiveSha256,
    "uv manifest archive sha256 is invalid",
  );
}

export async function verifyUvArtifact(build: LinuxBuild): Promise<UvBuildManifest> {
  const paths = linuxBuildPaths(build);
  const [artifactBuffer, manifestText] = await Promise.all([
    readFile(paths.uvArtifactPath),
    readFile(paths.uvManifestPath, "utf8"),
  ]);
  const artifact = new Uint8Array(
    artifactBuffer.buffer,
    artifactBuffer.byteOffset,
    artifactBuffer.byteLength,
  );
  assertLinuxElf(artifact, build);

  const manifest: unknown = JSON.parse(manifestText);
  assertUvBuildManifest(manifest, build);
  assert(sha256(artifact) === manifest.sha256, "uv executable sha256 does not match manifest");
  return manifest;
}

async function ensureUvArtifact(build: LinuxBuild): Promise<void> {
  const paths = linuxBuildPaths(build);
  try {
    await verifyUvArtifact(build);
    return;
  } catch {
    await Promise.all([
      rm(paths.uvArtifactPath, { force: true }),
      rm(paths.uvManifestPath, { force: true }),
    ]);
  }

  const temporaryDirectory = await mkdtemp(join(tmpdir(), "gapmeter-uv-build-"));
  try {
    const sourceUrl = uvArchiveUrl(build);
    const response = await fetch(sourceUrl);
    assert(response.ok, `could not download uv ${UV_VERSION}: HTTP ${response.status}`);
    const archive = new Uint8Array(await response.arrayBuffer());
    assert(
      sha256(archive) === build.uvArchiveSha256,
      `downloaded uv ${UV_VERSION} archive sha256 does not match the pinned digest`,
    );

    const archivePath = join(temporaryDirectory, "uv.tar.gz");
    await writeFile(archivePath, archive);
    const extractor = Bun.spawn(["tar", "-xzf", archivePath, "-C", temporaryDirectory], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([
      extractor.exited,
      new Response(extractor.stderr).text(),
    ]);
    if (exitCode !== 0) {
      throw new Error(`could not extract uv ${UV_VERSION}: ${stderr.trim()}`);
    }

    const extractedBuffer = await readFile(
      join(temporaryDirectory, `uv-${build.uvTarget}`, "uv"),
    );
    const extracted = new Uint8Array(
      extractedBuffer.buffer,
      extractedBuffer.byteOffset,
      extractedBuffer.byteLength,
    );
    assertLinuxElf(extracted, build);
    await mkdir(paths.outputDirectory, { recursive: true });
    await writeFile(paths.uvArtifactPath, extracted);
    await chmod(paths.uvArtifactPath, 0o755);

    const manifest: UvBuildManifest = {
      schemaVersion: 1,
      artifact: "uv",
      version: UV_VERSION,
      sha256: sha256(extracted),
      platform: "linux",
      architecture: build.architecture,
      libc: "glibc",
      target: build.uvTarget,
      source: {
        url: sourceUrl,
        archiveSha256: build.uvArchiveSha256,
      },
    };
    await writeFile(paths.uvManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function compileLinuxArtifact(build: LinuxBuild): Promise<void> {
  const paths = linuxBuildPaths(build);
  await mkdir(paths.outputDirectory, { recursive: true });
  await Promise.all([
    rm(paths.artifactPath, { force: true }),
    rm(paths.manifestPath, { force: true }),
  ]);

  const compiler = Bun.spawn([
    process.execPath,
    "build",
    "--compile",
    `--target=${build.target}`,
    `--outfile=${paths.artifactPath}`,
    resolve(repositoryRoot, "src", "cli.ts"),
  ], {
    cwd: repositoryRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await compiler.exited;
  if (exitCode !== 0) {
    throw new Error(`${build.target} cross-compilation failed with exit code ${exitCode}`);
  }

  // Cross-compiled files normally retain this bit, but set it explicitly for archives
  // produced on hosts whose default permissions differ.
  await chmod(paths.artifactPath, 0o755);
  const artifactBuffer = await readFile(paths.artifactPath);
  const artifact = new Uint8Array(
    artifactBuffer.buffer,
    artifactBuffer.byteOffset,
    artifactBuffer.byteLength,
  );
  assertLinuxElf(artifact, build);
  const manifest = await createManifest(build, artifact);
  await writeFile(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const verifyOnly = process.argv.includes("--verify-only");
  if (!verifyOnly) {
    // Keep the order stable so build output, failures, and generated provenance are
    // repeatable across developer machines and CI workers.
    for (const build of LINUX_BUILDS) {
      await compileLinuxArtifact(build);
      await ensureUvArtifact(build);
    }
  }

  for (const build of LINUX_BUILDS) {
    const manifest = await verifyLinuxArtifact(build);
    process.stdout.write(
      `Verified ${manifest.artifact} (${manifest.target}, sha256 ${manifest.sha256})\n`,
    );
    const uvManifest = await verifyUvArtifact(build);
    process.stdout.write(
      `Verified ${uvManifest.artifact} ${uvManifest.version} (${uvManifest.target}, sha256 ${uvManifest.sha256})\n`,
    );
  }
}

if (import.meta.main) {
  await main();
}
