#!/usr/bin/env node
// Render the demo tapes with VHS in the pinned container (scripts/demo/Dockerfile).
//
//   node scripts/demo/render.mjs [scene…] [--lang en|ja|all] [--jobs N] [--image tag]
//
// Needs Docker and a built CLI (npm run build). No bind mounts: the files a
// scene needs go into each container as a tar on stdin and the media come
// back as a tar on stdout, so it works the same under Docker Desktop, Colima
// and CI. Results land in:
//   site/media/<scene>.<lang>.{mp4,webm,png}        video and poster (code.aiand.com/media)
//   docs/assets/demos/<scene>.<lang>.gif            GIFs, at most 2 MB each
//   docs/assets/demos/<scene>-<still>.<lang>.png    stills for README and docs
//
// Inside the container it runs as `render.mjs --in-container <scene.lang>…`.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { LANGS, SCENES } from "./scenes.mjs";
import { OUT_DIR, tapeOutputs, tapePath } from "./tapes.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const IMAGE = "aiand-demo-vhs:local";
const GIF_LIMIT = 2 * 1024 * 1024;
/** What a scene needs inside the container: the built CLI and the harness. */
const INPUTS = [
  "package.json",
  "dist",
  "scripts/demo",
  "scripts/policy-metaharness",
  "test/net-guard.mjs",
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${result.status ?? result.signal}`);
  }
}

/** Shrink a GIF in place until it fits GIF_LIMIT: fewer frames, smaller, fewer colours. */
function fitGif(path) {
  const attempts = [
    { fps: 12, scale: 1, colors: 128 },
    { fps: 10, scale: 0.8, colors: 64 },
    { fps: 8, scale: 0.66, colors: 48 },
    { fps: 6, scale: 0.5, colors: 32 },
  ];
  for (const { fps, scale, colors } of attempts) {
    if (statSync(path).size <= GIF_LIMIT) return;
    const tmp = `${path}.tmp.gif`;
    run("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-i",
      path,
      "-vf",
      `fps=${fps},scale=trunc(iw*${scale}/2)*2:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`,
      tmp,
    ]);
    renameSync(tmp, path);
  }
  if (statSync(path).size > GIF_LIMIT) {
    rmSync(path, { force: true });
    throw new Error(`${path} is still over 2 MB`);
  }
}

/** Container side: render each `scene.lang` tape in turn. */
function renderInContainer(jobs) {
  mkdirSync(join(ROOT, OUT_DIR), { recursive: true });
  const failed = [];
  for (const job of jobs) {
    const match = /^(s[0-9]+)\.([a-z]+)$/.exec(job);
    if (!match || !SCENES[match[1]] || !LANGS.includes(match[2])) {
      throw new Error(`Invalid container job "${job}"`);
    }
    const [, sceneId, lang] = match;
    // Each scene starts from a clean /home/demo and no managed policy.
    rmSync("/etc/aiand/policy.json", { force: true });
    process.stderr.write(`\n== ${job}\n`);
    try {
      run("vhs", [tapePath(sceneId, lang)], { cwd: ROOT, stdio: ["ignore", 2, 2] });
      for (const file of tapeOutputs(sceneId, lang)) {
        if (!existsSync(join(ROOT, file))) throw new Error(`VHS did not write ${file}`);
        if (file.endsWith(".gif")) fitGif(join(ROOT, file));
      }
    } catch (error) {
      process.stderr.write(`!! ${job}: ${error.message}\n`);
      failed.push(job);
    }
  }
  // Keep going past a failed scene so its batch still returns the others;
  // the host finds the failures by their missing files.
  if (failed.length > 0) process.stderr.write(`!! failed: ${failed.join(", ")}\n`);
}

/** Host side: one container per batch, tar in, tar out. */
function renderBatch(image, batch) {
  return new Promise((resolve, reject) => {
    const tarFlags = process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : [];
    const pack = spawn("tar", [...tarFlags, "-cf", "-", ...INPUTS], {
      cwd: ROOT,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const container = spawn(
      "docker",
      [
        "run",
        "--rm",
        "-i",
        "--entrypoint",
        "sh",
        image,
        "-c",
        'tar -xf - -C /work && node scripts/demo/render.mjs --in-container "$@" >&2; tar -cf - -C /work scripts/demo/out',
        "render",
        ...batch,
      ],
      { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] },
    );
    const unpack = spawn("tar", ["-xf", "-", "-C", ROOT], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    pack.stdout.pipe(container.stdin);
    container.stdout.pipe(unpack.stdin);
    let failed = null;
    const recordFailure = (error) => {
      if (!failed) failed = error;
    };
    pack.on("error", recordFailure);
    container.on("error", recordFailure);
    unpack.on("error", recordFailure);
    pack.on("close", (code) => {
      if (code !== 0) recordFailure(new Error(`packing inputs exited ${code}`));
    });
    container.on("close", (code) => {
      if (code !== 0) recordFailure(new Error(`render of ${batch.join(", ")} exited ${code}`));
    });
    unpack.on("close", (code) => {
      if (failed) reject(failed);
      else if (code !== 0) reject(new Error(`unpacking ${batch.join(", ")} exited ${code}`));
      else resolve();
    });
  });
}

/** Move rendered files from scripts/demo/out to where the site and docs use them. */
function place(jobs) {
  const moved = [];
  for (const job of jobs) {
    const [sceneId, lang] = job.split(".");
    for (const file of tapeOutputs(sceneId, lang)) {
      const name = basename(file);
      const isVideoOrPoster =
        name === `${job}.mp4` || name === `${job}.webm` || name === `${job}.png`;
      const dir = isVideoOrPoster ? join("site", "media") : join("docs", "assets", "demos");
      mkdirSync(join(ROOT, dir), { recursive: true });
      renameSync(join(ROOT, file), join(ROOT, dir, name));
      moved.push(join(dir, name));
    }
  }
  return moved;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "in-container": { type: "boolean", default: false },
      lang: { type: "string", default: "all" },
      jobs: { type: "string", default: "3" },
      image: { type: "string" },
    },
  });
  if (values["in-container"]) return renderInContainer(positionals);

  if (!existsSync(join(ROOT, "dist", "index.js"))) {
    throw new Error("Build the CLI first: npm run build");
  }
  const scenes = positionals.length > 0 ? positionals : Object.keys(SCENES);
  for (const id of scenes) if (!SCENES[id]) throw new Error(`Unknown scene "${id}"`);
  if (values.lang !== "all" && !LANGS.includes(values.lang)) {
    throw new Error(`Unknown language "${values.lang}" (expected all, ${LANGS.join(", ")})`);
  }
  const langs = values.lang === "all" ? LANGS : [values.lang];
  const jobs = scenes.flatMap((id) => langs.map((lang) => `${id}.${lang}`));

  let image = values.image;
  if (!image) {
    run("docker", ["build", "-t", IMAGE, join(ROOT, "scripts", "demo")]);
    image = IMAGE;
  }
  rmSync(join(ROOT, OUT_DIR), { recursive: true, force: true });
  const parsedJobs = Number(values.jobs);
  if (!Number.isInteger(parsedJobs) || parsedJobs < 1 || parsedJobs > 8) {
    throw new Error(`Invalid --jobs value "${values.jobs}" (expected 1..8)`);
  }
  const width = Math.max(1, Math.min(parsedJobs, jobs.length));
  const batches = Array.from({ length: width }, (_, i) => jobs.filter((_, j) => j % width === i));
  const results = await Promise.allSettled(batches.map((batch) => renderBatch(image, batch)));
  const errors = results.filter((r) => r.status === "rejected").map((r) => r.reason.message);
  const failed = jobs.filter((job) => {
    const [sceneId, lang] = job.split(".");
    return tapeOutputs(sceneId, lang).some((file) => !existsSync(join(ROOT, file)));
  });
  for (const file of place(jobs.filter((job) => !failed.includes(job)))) {
    process.stdout.write(`${file}\n`);
  }
  if (failed.length > 0 || errors.length > 0) {
    for (const message of errors) process.stderr.write(`${message}\n`);
    throw new Error(`failed to render: ${failed.join(", ") || "(see above)"}`);
  }
}

await main();
