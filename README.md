# Roblox Group Image Uploader

Upload image files to a Roblox group as `Decal` assets with the Open Cloud Assets API.

## Requirements

- Node.js 18+
- A Roblox Open Cloud API key with `Assets` access and `Read` + `Write`
- Permission to create assets for the target group

## Setup

1. Copy `.env.example` to `.env`
2. Fill in:
   - `ROBLOX_API_KEY`
   - `ROBLOX_GROUP_ID`
   - `INPUT_DIR`

## Usage

Dry run:

```bash
node upload-images.mjs --dry-run
```

Upload:

```bash
node upload-images.mjs
```

Upload with custom per-file names/descriptions:

```bash
node upload-images.mjs --manifest ./manifest.example.json
```

## Output

The script writes:

- `output/upload-results.json`
- `output/upload-results.csv`

Each row includes:

- source file
- display name
- uploaded `assetId`
- moderation state
- status
- error text when a file fails

## Notes

- Supported formats: `.png`, `.jpg`, `.jpeg`, `.bmp`, `.tga`
- Files must be under Roblox upload limits
- The script creates assets as `Decal`
- It polls the operation endpoint until processing finishes
