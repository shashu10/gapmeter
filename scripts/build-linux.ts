#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export const ELF_MACHINE_X86_64 = 62 as const;
export const ELF_MACHINE_AARCH64 = 183 as const;

export const LINUX_BUILDS = [
  {
    target: "bun-linux-x64",
    outputDirectoryName: "linux-x64",
    architecture: "x86_64",
    elfMachine: ELF_MACHINE_X86_64,
    elfMachineName: "x86-64",
  },
  {
    target: "bun-linux-arm64",
    outputDirectoryName: "linux-arm64",
    architecture: "aarch64",
    elfMachine: ELF_MACHINE_AARCH64,
    elfMachineName: "AArch64",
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
}

export function linuxBuildPaths(build: LinuxBuild): LinuxBuildPaths {
  const outputDirectory = resolve(repositoryRoot, "dist", build.outputDirectoryName);
  return {
    outputDirectory,
    artifactPath: resolve(outputDirectory, "gapmeter"),
    manifestPath: resolve(outputDirectory, "manifest.json"),
  };
}

export const linuxArtifactPath = linuxBuildPaths(LINUX_BUILDS[0]).artifactPath;
export const linuxManifestPath = linuxBuildPaths(LINUX_BUILDS[0]).manifestPath;
export const linuxArm64ArtifactPath = linuxBuildPaths(LINUX_BUILDS[1]).artifactPath;
export const linuxArm64ManifestPath = linuxBuildPaths(LINUX_BUILDS[1]).manifestPath;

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
    }
  }

  for (const build of LINUX_BUILDS) {
    const manifest = await verifyLinuxArtifact(build);
    process.stdout.write(
      `Verified ${manifest.artifact} (${manifest.target}, sha256 ${manifest.sha256})\n`,
    );
  }
}

if (import.meta.main) {
  await main();
}
