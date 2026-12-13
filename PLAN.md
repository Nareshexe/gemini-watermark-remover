# Batch Image Watermark Removal — Revised Implementation Plan

> **Note:** This revised plan incorporates all 9 review requirements, addressing ad removal, verified engine signatures, low-confidence watermark detection policies, ZIP32 safety, memory lifecycle management, and a comprehensive multi-scenario test suite. No source files have been modified.

---

## 1. Review Requirements Mapping

| # | Requirement | Implementation Strategy |
| :--- | :--- | :--- |
| **1** | **Direct downloads (No ads)** | Remove all `handleDownloadAd()` and Monetag redirect calls from both individual and ZIP downloads. Direct file downloads only. |
| **2** | **ZIP32 validation & deduplication** | Validate 32-bit limits (file size < 4 GB, total archive < 4 GB, entries > 0). Deduplicate conflicting filenames (e.g. `clean_photo.png`, `clean_photo_2.png`). |
| **3** | **Verified pipeline signatures** | Verified actual arguments: `grabImageFrame(file)`, `detectWatermarkCandidate(imageData, width, height, bg96)`, `getWatermarkInfo(w, h)`, and in-place `cleanFrame(bg96, copy, w, h, base, settings)`. |
| **4** | **Detection confidence policy** | When `matchFound === false` (score < 0.10), do not silently clean with presets. Mark item as `Needs Review / Skipped` with a visible warning and exclude from the ZIP bundle to prevent image distortion. |
| **5** | **Explicit memory lifecycle** | Explicitly close `ImageBitmap` via `bmp.close()`, zero canvas dimensions (`c.width = 0; c.height = 0`), track all `Blob` URLs, and revoke on batch reset or reload. Keep result Blobs available until reset. |
| **6** | **Enforce `.png` extension** | Output is encoded as `image/png`. Normalize all exported filenames to `.png` regardless of input format (`.jpg`, `.webp` → `.png`). |
| **7** | **Preserve single-image tuner** | When 1 file is selected, route to the existing live tuner with sliders, zoom boxes, and presets. |
| **8** | **Video untouched** | Zero changes to `initVideoRemover()`, `VideoWatermarkEngine`, or `#panel-video`. |
| **9** | **Comprehensive test plan** | 11-point testing matrix covering 1, 2, 5 files, mixed formats, duplicates, corrupt files, low confidence, 4K memory, ZIP extractors, and repeated batches. |

---

## 2. Verified Engine Signatures & Data Flow (Requirement 3)

The existing codebase in `main.js` was audited to verify exact function signatures and data contracts:

```
[File (Blob/File)]
       │
       ▼
[grabImageFrame(file)]
  ↳ Returns: { width: int, height: int, imageData: ImageData }
       │
  ┌────┴──────────────────────────┐
  ▼                               ▼
[getWatermarkInfo(w, h)]   [detectWatermarkCandidate(imageData, w, h, bg96)]
  ↳ Base box { size, x, y }       ↳ { matchFound, score, offsetX, offsetY, sizeScale, gain, name }
                                  │
                                  ▼
                    [matchFound === true && score >= 0.10?]
                         │                     │
                     YES │                     │ NO (Uncertain)
                         ▼                     ▼
             [Clone ImageData copy]      [Mark 'needs_review' / 'skipped']
                         │               [Do NOT clean. Exclude from ZIP.]
                         ▼               [Offer 'Open in Single Tuner' link]
             [cleanFrame(bg96, copy, w, h, base, detected)]
                         │
                         ▼
             [Canvas.putImageData(copy, 0, 0)]
                         │
                         ▼
             [Canvas.toBlob('image/png')]
                         │
                         ▼
             [Completed & Direct Download Ready]
```

### Exact Signatures Audited:
1. **`grabImageFrame(file)`** (`main.js:1292`):
   - Input: `File`
   - Returns: `Promise<{ width: number, height: number, imageData: ImageData }>`
   - Internal mechanism: Creates `createImageBitmap(file, { imageOrientation: 'from-image' })`, draws to temporary canvas, reads `cx.getImageData(0, 0, width, height)`, closes bitmap, returns `ImageData`.
2. **`watermarkEngine.getWatermarkInfo(width, height)`** (`main.js:68`):
   - Returns: `{ size: number, x: number, y: number, width: number, height: number }`
3. **`detectWatermarkCandidate(imageData, width, height, bgImg)`** (`main.js:687`):
   - `bgImg`: `watermarkEngine.bg96` (HTMLImageElement)
   - Returns candidate match:
     ```javascript
     {
       matchFound: boolean,     // true if refinedScore >= 0.10
       score: number,          // 0.0 to 1.0 normalized confidence
       presetKey: string,      // 'new' | 'classic'
       name: string,           // e.g. "Gemini & Nano Banana (Adaptive) (96px)"
       offsetX: number,        // pixel offset relative to base.x
       offsetY: number,        // pixel offset relative to base.y
       sizeScale: number,      // scale factor (0.5 to 2.5)
       gain: number            // alpha gain (0.6 to 1.0)
     }
     ```
4. **`cleanFrame(bgImg, imageData, width, height, base, opts)`** (`main.js:126`):
   - **Crucial finding:** `cleanFrame` mutates `imageData` **in-place**.
   - Input parameters:
     - `bgImg`: `HTMLImageElement` (`watermarkEngine.bg96`)
     - `imageData`: `ImageData` instance (to protect the original preview, a clone `new ImageData(new Uint8ClampedArray(imageData.data), width, height)` must be passed)
     - `width`: integer
     - `height`: integer
     - `base`: result of `getWatermarkInfo(width, height)`
     - `opts`: `{ gain, offsetX, offsetY, sizeScale }`
   - Returns: `{ wm: box, roi: box }`

---

## 3. Watermark Detection Confidence Policy (Requirement 4)

In single-image mode, a user visually inspects the zoomed live preview and manually adjusts sliders if detection fails. In batch mode, there is no manual intervention per image.

**Zero Silent Failures Rule:**
An image must **never** be silently cleaned with fallback presets and presented as "Completed" if watermark detection is uncertain. Blindly applying a fallback watermark mask to an image without a detected watermark creates visible blur/artifacts.

### Confidence Thresholds:
1. **High Confidence (`matchFound === true` and `score >= 0.10`):**
   - Candidate confirmed.
   - Clean frame using detected layout, offset, and scale.
   - Set status to `'completed'`.
   - Card displays: `✅ Cleaned (Detected: ${name}, ${Math.round(score * 100)}% match)`.
   - Included in the batch ZIP file.
2. **Low Confidence / No Watermark (`matchFound === false` or `score < 0.10`):**
   - Watermark position cannot be reliably verified.
   - **Do NOT clean the image.**
   - Set status to `'needs_review'` (or `'skipped'`).
   - Card displays an amber warning:
     `⚠️ Watermark not detected with high confidence (Score: ${Math.round(score * 100)}%). Skipped to prevent image damage.`
   - Excluded from the batch ZIP file by default.
   - Provide an inline action: `[Open in Tuner]` which loads this specific image into the single-image tuner for manual adjustment.

---

## 4. Zero-Dependency ZIP32 Generator with Strict Safety (Requirements 1 & 2)

### 4.1 Direct Downloads (Zero Advertising Redirects)
- All download interactions (`btn-download-single` and `btn-download-all-zip`) are direct file triggers (`<a download="..." href="...">.click()`).
- No calls to `handleDownloadAd()`, `handleExportAd()`, or Monetag redirect URLs will be executed.

### 4.2 ZIP32 Specification Limits & Validation
- **Single file size limit:** 4,294,967,295 bytes (4 GB - 1).
- **Total central directory offset limit:** 4,294,967,295 bytes.
- **Entry count limit:** 65,535 files (batch is strictly capped at 5).
- **Empty bundle protection:** If 0 items succeeded (e.g. all failed or were skipped), the ZIP button is disabled, and an informative error is shown.
- **Buffer allocation protection:** Wrapped in `try...catch` to intercept any `RangeError` if a browser environment runs out of contiguous memory.

### 4.3 Unique Filename Deduplication
If multiple files in a batch share the same original name (e.g. `upload.png` and `upload.png`), collision is prevented:

```javascript
function generateUniqueCleanName(originalName, usedNamesSet) {
  // Requirement 6: Always normalize extension to .png
  const baseName = originalName.replace(/\.[^/.]+$/, '').trim() || 'image';
  const sanitized = baseName.replace(/[^a-zA-Z0-9_\-\s]/g, '_');
  
  let candidate = `clean_${sanitized}.png`;
  let counter = 2;
  while (usedNamesSet.has(candidate.toLowerCase())) {
    candidate = `clean_${sanitized}_${counter}.png`;
    counter++;
  }
  usedNamesSet.add(candidate.toLowerCase());
  return candidate;
}
```

### 4.4 Verified ZIP32 Generator Code Structure:

```javascript
// 32-bit CRC Table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function calculateCrc32(uint8Array) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < uint8Array.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ uint8Array[i]) & 0xFF];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function getDosDateTime(date = new Date()) {
  const d = date;
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { dosTime, dosDate };
}

async function createZipArchiveBlob(fileEntries) {
  if (!fileEntries || fileEntries.length === 0) {
    throw new Error('No completed images available to package into ZIP.');
  }
  if (fileEntries.length > 65535) {
    throw new Error('ZIP32 entry limit exceeded (maximum 65535 files).');
  }

  const { dosTime, dosDate } = getDosDateTime();
  const localHeadersAndData = [];
  const centralDirectoryHeaders = [];
  let currentOffset = 0;

  for (const entry of fileEntries) {
    const dataBytes = new Uint8Array(await entry.blob.arrayBuffer());
    
    // Validate ZIP32 4 GB individual file limit
    if (dataBytes.byteLength >= 0xFFFFFFFF) {
      throw new Error(`File "${entry.name}" exceeds the 4 GB ZIP32 size limit.`);
    }

    const nameBytes = new TextEncoder().encode(entry.name);
    const crc = calculateCrc32(dataBytes);
    const size = dataBytes.byteLength;

    // Validate ZIP32 4 GB offset limit
    if (currentOffset >= 0xFFFFFFFF) {
      throw new Error('Total archive size exceeds the 4 GB ZIP32 offset limit.');
    }

    // 1. Local File Header (30 bytes + name)
    const lfh = new DataView(new ArrayBuffer(30));
    lfh.setUint32(0, 0x04034b50, true);     // Signature
    lfh.setUint16(4, 20, true);             // Version needed: 2.0
    lfh.setUint16(6, 0x0800, true);          // General flag: UTF-8
    lfh.setUint16(8, 0, true);               // Method: 0 (Store)
    lfh.setUint16(10, dosTime, true);        // Mod time
    lfh.setUint16(12, dosDate, true);        // Mod date
    lfh.setUint32(14, crc, true);            // CRC-32
    lfh.setUint32(18, size, true);           // Compressed size
    lfh.setUint32(22, size, true);           // Uncompressed size
    lfh.setUint16(26, nameBytes.length, true); // Name length
    lfh.setUint16(28, 0, true);              // Extra field length

    localHeadersAndData.push(lfh.buffer, nameBytes, dataBytes);

    // 2. Central Directory File Header (46 bytes + name)
    const cdfh = new DataView(new ArrayBuffer(46));
    cdfh.setUint32(0, 0x02014b50, true);     // Signature
    cdfh.setUint16(4, 20, true);             // Version made by
    cdfh.setUint16(6, 20, true);             // Version needed
    cdfh.setUint16(8, 0x0800, true);         // Flags: UTF-8
    cdfh.setUint16(10, 0, true);             // Method: Store
    cdfh.setUint16(12, dosTime, true);
    cdfh.setUint16(14, dosDate, true);
    cdfh.setUint32(16, crc, true);
    cdfh.setUint32(20, size, true);
    cdfh.setUint32(24, size, true);
    cdfh.setUint16(28, nameBytes.length, true);
    cdfh.setUint16(30, 0, true);             // Extra length
    cdfh.setUint16(32, 0, true);             // Comment length
    cdfh.setUint16(34, 0, true);             // Disk number start
    cdfh.setUint16(36, 0, true);             // Internal attrs
    cdfh.setUint32(38, 0, true);             // External attrs
    cdfh.setUint32(42, currentOffset, true); // Relative offset of LFH

    centralDirectoryHeaders.push(cdfh.buffer, nameBytes);

    currentOffset += 30 + nameBytes.length + size;
  }

  const cdSize = centralDirectoryHeaders.reduce((acc, b) => acc + b.byteLength, 0);

  // Validate End-of-Central-Directory offset limits
  if (currentOffset + cdSize >= 0xFFFFFFFF) {
    throw new Error('Total archive exceeds 4 GB limit.');
  }

  // 3. End of Central Directory Record (22 bytes)
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);      // Signature
  eocd.setUint16(4, 0, true);               // Disk number
  eocd.setUint16(6, 0, true);               // CD disk number
  eocd.setUint16(8, fileEntries.length, true);  // Entries on this disk
  eocd.setUint16(10, fileEntries.length, true); // Total entries
  eocd.setUint32(12, cdSize, true);         // Size of CD
  eocd.setUint32(16, currentOffset, true);  // Offset of CD
  eocd.setUint16(20, 0, true);              // Comment length

  return new Blob([...localHeadersAndData, ...centralDirectoryHeaders, eocd.buffer], {
    type: 'application/zip'
  });
}
```

---

## 5. Explicit Memory Lifecycle & Cleanup (Requirement 5)

AI images generated at high resolutions (e.g. 2048×2048 or 4096×4096) consume ~16.8 MB to ~67 MB of raw uncompressed RGBA pixel memory.

```
[Batch Session Idle]
        │
        ▼ (User selects up to 5 images)
[Cleanup Previous: Revoke URLs & purge batch state]
        │
        ▼ (Begin Sequential Loop)
┌────────────────────────────────────────────────────────┐
│ 1. Read file: grabImageFrame()                         │
│ 2. bmp.close() immediately                             │
│ 3. detectWatermarkCandidate()                          │
│ 4. cleanFrame() on cloned ImageData                    │
│ 5. canvas.toBlob('image/png')                          │
│ 6. Reset canvas: canvas.width = 0, canvas.height = 0   │
│ 7. Dereference raw ImageData copy                      │
└────────────────────────────────────────────────────────┘
        │
        ▼ (All items processed)
[Retain Blobs in memory for download / ZIP]
        │
        ▼ (User clicks 'Reset' or uploads new batch)
[Revoke all active Object URLs & purge batch state]
```

### Cleanup Rules:
1. **`ImageBitmap`**: Closed via `bmp.close()` immediately after drawing onto the decode canvas inside `grabImageFrame()`.
2. **Temporary Canvases**: Both the decode canvas and the export canvas are explicitly resized to `0×0` (`c.width = 0; c.height = 0`) immediately after extracting `ImageData` or converting to `Blob`.
3. **`ImageData` Clones**: The working copy `new ImageData(...)` is scoped locally within the function turn so the garbage collector can reclaim the buffer as soon as `toBlob()` completes.
4. **Result Blobs Retention**: Final cleaned `Blob` objects are held in memory (`item.cleanedBlob`) so the user can download them individually or as a ZIP.
5. **URL Tracking & Revocation**:
   - An array `activeObjectUrls` tracks all URLs generated by `URL.createObjectURL()`.
   - Before starting any new single-image or batch upload, or when the user clicks "Reset", a cleanup function runs:
     ```javascript
     function purgeBatchMemory() {
       activeObjectUrls.forEach(url => URL.revokeObjectURL(url));
       activeObjectUrls = [];
       batchState.items = [];
     }
     ```

---

## 6. Comprehensive 11-Scenario Test Matrix (Requirement 9)

| # | Test Scenario | Test Input / Fixture | Expected Behavior | Verification Criteria |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Single Image Upload** | 1 Gemini image (PNG) | Routes to existing single-image tuner. Tuner container and sliders appear. Batch UI remains hidden. | `#img-tuner-container` is visible; `#img-batch-container` is hidden. Sliders and zoom boxes work. |
| **2** | **Two Images Upload** | 2 Gemini images (PNG) | Routes to batch mode. Tuner is hidden. Batch cards appear in queued state, process sequentially, then complete. | Sequential status changes (`queued` → `processing` → `completed`). Progress bar advances 50% → 100%. |
| **3** | **Five Images (Max Allowed)** | 5 Gemini images | All 5 queued and processed one-by-one. No memory degradation or tab crashes. | All 5 cards complete. Master ZIP contains 5 files. Total process memory stays flat. |
| **4** | **Over-Limit Upload** | 6 or more images | Drop/change handler rejects selection. Shows non-blocking alert banner: *"Maximum 5 images allowed per batch."* | No processing starts. Dropzone remains ready. |
| **5** | **Mixed Formats** | 1 PNG, 1 JPG, 1 WebP | All 3 decoded correctly. Exported files all use `.png` extension and valid PNG headers. | Result filenames: `clean_a.png`, `clean_b.png`, `clean_c.png`. Valid PNG magic bytes (`89 50 4E 47`). |
| **6** | **Duplicate Filenames** | 2 files named `gemini.png` | Processed cleanly. Filename deduplicator appends numeric suffix to prevent collision. | Outputs: `clean_gemini.png` and `clean_gemini_2.png`. ZIP contains two distinct files. |
| **7** | **Corrupt / Invalid File** | 1 valid PNG + 1 corrupt/txt file | Valid file completes. Corrupt file fails with readable error badge. Queue continues smoothly. | Item 1: `completed`. Item 2: `failed` (*"Could not read image file"*). ZIP button bundles only Item 1. |
| **8** | **Failed / Low Detection** | Image with no watermark (e.g. photo of landscape) | `matchFound === false`. Status marked `needs_review`. Image is NOT cleaned. Excluded from ZIP. | Card shows amber warning badge. ZIP does not include unconfident clean. `[Open in Tuner]` button visible. |
| **9** | **High-Resolution Images** | 2x 4096×4096 images | Sequential processing ensures peak memory never exceeds ~1 raw buffer. Bitmaps and canvases zeroed. | Memory heap returns to baseline after each image. No browser tab OOM crashes. |
| **10** | **ZIP Archive Extraction** | Completed batch ZIP | Download ZIP and extract via native OS extractors. | Extracts without errors on Windows File Explorer, macOS Archive Utility, Linux `unzip`, and 7-Zip. |
| **11** | **Repeated Batch Sessions** | Run 5 images, reset, run 5 images, reset, upload 1 image | Memory lifecycle clean. Old object URLs revoked. No cross-batch state bleeding. | DevTools Memory tab shows 0 detached canvas elements or orphaned Blob URLs after reset. |

---

## 7. Step-by-Step Implementation Plan

### Step 1: Markup Updates (`index.html`)
- Update `#img-input` to add `multiple`:
  ```html
  <input id="img-input" type="file" accept="image/*" multiple class="hidden" />
  ```
- Update dropzone subtitle copy to clarify up to 5 images.
- Add `#img-batch-container` (hidden by default) inside `#panel-image`:
  - Progress header: `Cleaning images (X of Y completed)...`
  - Overall progress bar: `.progress-bar-container` and `.progress-bar-fill`
  - Items list container: `#batch-items-list`
  - Action footer:
    - `btn-batch-download-zip` ("Download All Cleaned Images (.ZIP)")
    - `btn-batch-reset` ("Start New Batch")

### Step 2: ZIP32 Utility Implementation (`main.js`)
- Add `CRC32_TABLE` and `calculateCrc32()`.
- Add `getDosDateTime()`.
- Implement `createZipArchiveBlob(fileEntries)` with size/offset validation and error handling.

### Step 3: Headless Image Processing Function (`main.js`)
- Implement `async function processSingleImageAuto(file, watermarkEngine)`:
  - Call `grabImageFrame(file)` -> `{ width, height, imageData }`.
  - Get base box: `watermarkEngine.getWatermarkInfo(width, height)`.
  - Run `detectWatermarkCandidate(imageData, width, height, watermarkEngine.bg96)`.
  - Check confidence:
    - If `!detected.matchFound || detected.score < 0.10`:
      return `{ status: 'needs_review', score: detected.score, name: detected.name }`.
    - If confident:
      Clone `ImageData` copy.
      Call `cleanFrame(watermarkEngine.bg96, copy, width, height, base, detected)`.
      Draw `copy` to temporary canvas, call `canvas.toBlob(r, 'image/png')`.
      Zero canvas dimensions (`c.width = 0; c.height = 0`).
      Return `{ status: 'completed', blob, width, height, detected }`.

### Step 4: Batch Orchestration & UI Controller (`main.js`)
- Implement `handleBatchImageFiles(files)`:
  - If `files.length > 5`: display warning banner and abort.
  - If `files.length === 1`: invoke existing `handleImageFile(files[0])`.
  - If `files.length >= 2`:
    - Purge previous batch memory via `purgeBatchMemory()`.
    - Initialize `batchState.items` with unique names.
    - Render queue list with `queued` status pills.
    - Run sequential loop updating status pills, progress bar, and preview thumbnails.
    - Attach direct download handlers (NO ad redirects).
    - Enable "Download All (.ZIP)" button packaging all items with `status === 'completed'`.

### Step 5: Batch Styling (`style.css`)
- Add styling for `#img-batch-container`, `.batch-item-card`, `.batch-preview-thumb`, `.batch-status-pill` (`queued`, `processing`, `completed`, `warning`, `failed`), and `.batch-actions-bar`.
- Fully responsive layout for mobile and desktop screens.

---

## 8. Remaining Technical Uncertainties & Design Decisions

1. **Low-Confidence Image Action in Batch View:**
   - *Decision taken:* When an image has `matchFound === false` (score < 0.10), cleaning is aborted to prevent background corruption. The card offers an **"Open in Tuner"** button. If clicked, does it open that image in the tuner and replace the batch view, or open in a modal?
   - *Recommendation:* Loading it directly into the single-image tuner (`handleImageFile(item.file)`) after a user confirmation prompt is the cleanest and requires 0 new modal infrastructure.
2. **ZIP File Timestamps:**
   - Standard MS-DOS timestamps (`getDosDateTime()`) are implemented to avoid "Jan 1, 1980" timestamp display in Windows File Explorer.
3. **Dropzone Drag-Over Lockout During Active Batch:**
   - While the sequential loop is executing (`isProcessing = true`), the dropzone will be visually disabled to prevent race conditions or queue corruption from mid-process file drops.
