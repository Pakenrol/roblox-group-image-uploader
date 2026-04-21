#!/usr/bin/env node

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const API_BASE = "https://apis.roblox.com/assets/v1";
const SUPPORTED_EXTENSIONS = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".bmp", "image/bmp"],
  [".tga", "image/tga"],
]);

function printHelp() {
  console.log(`
Usage:
  node upload-images.mjs [options]

Options:
  --env <path>              Path to .env file. Default: ./.env
  --input-dir <path>        Directory with images. Default: INPUT_DIR from env
  --output-dir <path>       Directory for reports. Default: OUTPUT_DIR or ./output
  --group-id <id>           Roblox group ID. Default: ROBLOX_GROUP_ID from env
  --api-key <key>           Open Cloud API key. Default: ROBLOX_API_KEY from env
  --description <text>      Default description for every asset
  --manifest <path>         Optional JSON manifest with per-file metadata
  --concurrency <n>         Parallel uploads. Default: 2
  --poll-interval-ms <n>    Operation polling interval. Default: 3000
  --dry-run                 Validate config and list files without uploading
  --help                    Show this help

Manifest format:
  {
    "banner01.png": { "displayName": "Banner 01", "description": "..." },
    "folder/banner02.png": { "displayName": "Banner 02" }
  }

Notes:
  - Supported formats: .png, .jpg, .jpeg, .bmp, .tga
  - Roblox docs list a 20 MB size limit per uploaded file
  - This script creates new assets and polls the operation until completion
`);
}

function parseArgv(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help") {
      options.help = true;
      continue;
    }
    if (token === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const nextValue = argv[index + 1];
    if (!nextValue || nextValue.startsWith("--")) {
      throw new Error(`Missing value for ${token}`);
    }
    options[token.slice(2)] = nextValue;
    index += 1;
  }
  return options;
}

async function loadEnvFile(envPath) {
  try {
    const raw = await readFile(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const separatorIndex = trimmed.indexOf("=");
      if (separatorIndex === -1) {
        continue;
      }
      const key = trimmed.slice(0, separatorIndex).trim();
      let value = trimmed.slice(separatorIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

async function listImageFiles(rootDir) {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const absolutePath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const nestedFiles = await listImageFiles(absolutePath);
      files.push(...nestedFiles);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const extension = path.extname(entry.name).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(extension)) {
      continue;
    }
    files.push(absolutePath);
  }

  return files.sort((left, right) => left.localeCompare(right));
}

function parseInteger(name, value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function deriveDisplayName(relativePath) {
  const parsed = path.parse(relativePath);
  return parsed.name.replace(/[_-]+/g, " ").trim() || parsed.name;
}

async function loadManifest(manifestPath) {
  if (!manifestPath) {
    return {};
  }
  const raw = await readFile(manifestPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Manifest must be a JSON object keyed by file name");
  }
  return parsed;
}

function resolveManifestEntry(manifest, relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  return manifest[normalized] ?? manifest[path.basename(normalized)] ?? null;
}

async function uploadAsset({ apiKey, groupId, filePath, relativePath, description, manifestEntry }) {
  const fileBuffer = await readFile(filePath);
  const extension = path.extname(filePath).toLowerCase();
  const contentType = SUPPORTED_EXTENSIONS.get(extension);
  if (!contentType) {
    throw new Error(`Unsupported file type: ${filePath}`);
  }

  const displayName = manifestEntry?.displayName ?? deriveDisplayName(relativePath);
  const assetDescription = manifestEntry?.description ?? description ?? "";
  const requestPayload = {
    assetType: "Decal",
    displayName,
    description: assetDescription,
    creationContext: {
      creator: {
        groupId: Number(groupId),
      },
    },
  };

  const form = new FormData();
  form.set("request", JSON.stringify(requestPayload));
  form.set("fileContent", new Blob([fileBuffer], { type: contentType }), path.basename(filePath));

  const response = await fetch(`${API_BASE}/assets`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
    },
    body: form,
  });

  const bodyText = await response.text();
  let body = null;
  if (bodyText) {
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = bodyText;
    }
  }

  if (!response.ok) {
    const message =
      typeof body === "object" && body?.message
        ? body.message
        : typeof body === "string" && body
          ? body
          : `HTTP ${response.status}`;
    throw new Error(`Upload failed for ${relativePath}: ${message}`);
  }

  const operationPath = body?.path;
  if (!operationPath) {
    throw new Error(`Upload succeeded but no operation path returned for ${relativePath}`);
  }

  return {
    operationPath,
    displayName,
    description: assetDescription,
    contentType,
  };
}

async function waitForOperation({ apiKey, operationPath, pollIntervalMs }) {
  const operationId = operationPath.replace(/^operations\//, "");

  while (true) {
    const response = await fetch(`${API_BASE}/operations/${operationId}`, {
      headers: {
        "x-api-key": apiKey,
      },
    });

    const data = await response.json();
    if (!response.ok) {
      const message = data?.message ?? `HTTP ${response.status}`;
      throw new Error(`Polling failed for ${operationPath}: ${message}`);
    }

    if (data.done) {
      if (data.error) {
        throw new Error(
          `Operation ${operationPath} failed: ${data.error.message ?? JSON.stringify(data.error)}`,
        );
      }
      return data.response ?? null;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let currentIndex = 0;

  async function next() {
    const index = currentIndex;
    currentIndex += 1;
    if (index >= items.length) {
      return;
    }

    try {
      results[index] = await worker(items[index], index);
    } catch (error) {
      results[index] = { ok: false, error };
    }

    await next();
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

function toCsv(rows) {
  const headers = [
    "file",
    "displayName",
    "assetId",
    "moderationState",
    "status",
    "error",
  ];

  const escaped = (value) => {
    const text = String(value ?? "");
    if (/[",\n]/.test(text)) {
      return `"${text.replaceAll('"', '""')}"`;
    }
    return text;
  };

  return [headers.join(","), ...rows.map((row) => headers.map((header) => escaped(row[header])).join(","))].join(
    "\n",
  );
}

async function main() {
  const options = parseArgv(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const envPath = path.resolve(options.env ?? ".env");
  await loadEnvFile(envPath);

  const inputDir = path.resolve(options["input-dir"] ?? process.env.INPUT_DIR ?? "");
  const outputDir = path.resolve(options["output-dir"] ?? process.env.OUTPUT_DIR ?? "./output");
  const apiKey = options["api-key"] ?? process.env.ROBLOX_API_KEY;
  const groupId = options["group-id"] ?? process.env.ROBLOX_GROUP_ID;
  const description = options.description ?? process.env.DEFAULT_DESCRIPTION ?? "";
  const manifestPath = options.manifest ? path.resolve(options.manifest) : null;
  const concurrency = parseInteger("concurrency", options.concurrency ?? process.env.CONCURRENCY, 2);
  const pollIntervalMs = parseInteger(
    "poll-interval-ms",
    options["poll-interval-ms"] ?? process.env.POLL_INTERVAL_MS,
    3000,
  );

  if (!inputDir) {
    throw new Error("input directory is required. Set INPUT_DIR or pass --input-dir");
  }
  if (!apiKey && !options.dryRun) {
    throw new Error("Roblox API key is required. Set ROBLOX_API_KEY or pass --api-key");
  }
  if (!groupId) {
    throw new Error("Roblox group ID is required. Set ROBLOX_GROUP_ID or pass --group-id");
  }

  const manifest = await loadManifest(manifestPath);
  const files = await listImageFiles(inputDir);
  if (files.length === 0) {
    throw new Error(`No supported image files found in ${inputDir}`);
  }

  console.log(`Found ${files.length} image file(s) in ${inputDir}`);
  console.log(`Target group: ${groupId}`);
  console.log(`Output directory: ${outputDir}`);
  console.log(`Concurrency: ${concurrency}`);

  if (options.dryRun) {
    for (const filePath of files) {
      const relativePath = path.relative(inputDir, filePath);
      const manifestEntry = resolveManifestEntry(manifest, relativePath);
      console.log(`- ${relativePath} -> ${manifestEntry?.displayName ?? deriveDisplayName(relativePath)}`);
    }
    return;
  }

  await mkdir(outputDir, { recursive: true });

  const results = await runWithConcurrency(files, concurrency, async (filePath, index) => {
    const relativePath = path.relative(inputDir, filePath);
    const manifestEntry = resolveManifestEntry(manifest, relativePath);

    console.log(`[${index + 1}/${files.length}] Uploading ${relativePath}`);

    try {
      const uploadResult = await uploadAsset({
        apiKey,
        groupId,
        filePath,
        relativePath,
        description,
        manifestEntry,
      });

      console.log(`[${index + 1}/${files.length}] Waiting for operation ${uploadResult.operationPath}`);
      const asset = await waitForOperation({
        apiKey,
        operationPath: uploadResult.operationPath,
        pollIntervalMs,
      });

      const moderationState = asset?.moderationResult?.moderationState ?? "";
      const assetId = asset?.assetId ?? "";

      console.log(
        `[${index + 1}/${files.length}] Completed ${relativePath} -> asset ${assetId} (${moderationState || "unknown"})`,
      );

      return {
        ok: true,
        file: relativePath,
        displayName: uploadResult.displayName,
        assetId,
        moderationState,
        status: "uploaded",
        error: "",
        operationPath: uploadResult.operationPath,
      };
    } catch (error) {
      console.error(`[${index + 1}/${files.length}] Failed ${relativePath}: ${error.message}`);
      return {
        ok: false,
        file: relativePath,
        displayName: manifestEntry?.displayName ?? deriveDisplayName(relativePath),
        assetId: "",
        moderationState: "",
        status: "failed",
        error: error.message,
        operationPath: "",
      };
    }
  });

  const normalizedResults = results.map((result) => {
    if (result && "file" in result) {
      return result;
    }
    return {
      ok: false,
      file: "",
      displayName: "",
      assetId: "",
      moderationState: "",
      status: "failed",
      error: result?.error?.message ?? "Unknown error",
      operationPath: "",
    };
  });

  const jsonPath = path.join(outputDir, "upload-results.json");
  const csvPath = path.join(outputDir, "upload-results.csv");

  await writeFile(jsonPath, `${JSON.stringify(normalizedResults, null, 2)}\n`, "utf8");
  await writeFile(csvPath, `${toCsv(normalizedResults)}\n`, "utf8");

  const failedCount = normalizedResults.filter((result) => result.status === "failed").length;
  console.log(`Finished with ${normalizedResults.length - failedCount} success(es) and ${failedCount} failure(s).`);
  console.log(`Report written to ${jsonPath}`);
  console.log(`CSV written to ${csvPath}`);

  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
