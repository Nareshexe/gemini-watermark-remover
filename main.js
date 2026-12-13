// ── 1. Engine Core (alphaMap, blendModes, geometry, smart patch, tuner) ──
const ALPHA_THRESHOLD = 0.002;
const MAX_ALPHA = 0.99;
const LOGO_VALUE = 255;

// Cache normalized alpha & gradient templates per source image element
const alphaTemplateCache = new WeakMap();

function calculateAlphaMap(bgCaptureImageData) {
  const { width, height, data } = bgCaptureImageData;
  const alphaMap = new Float32Array(width * height);
  for (let i = 0; i < alphaMap.length; i++) {
    const idx = i * 4;
    alphaMap[i] = Math.max(data[idx], data[idx + 1], data[idx + 2]) / 255.0;
  }
  return alphaMap;
}

function selectTemplateImage(bgSource, size) {
  if (bgSource && typeof bgSource.getTemplateForSize === 'function') {
    return bgSource.getTemplateForSize(size);
  }
  if (bgSource && bgSource.bg48 && bgSource.bg96) {
    return size <= 48 ? bgSource.bg48 : bgSource.bg96;
  }
  return bgSource;
}

function getAlphaTemplateData(bgSource, size) {
  const bgImg = selectTemplateImage(bgSource, size);
  let sizeCache = alphaTemplateCache.get(bgImg);
  if (!sizeCache) {
    sizeCache = new Map();
    alphaTemplateCache.set(bgImg, sizeCache);
  }
  if (sizeCache.has(size)) {
    return sizeCache.get(size);
  }

  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const cx = c.getContext('2d', { willReadFrequently: true });
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(bgImg, 0, 0, size, size);
  const imgData = cx.getImageData(0, 0, size, size);
  c.width = 0;
  c.height = 0;

  const alphas = calculateAlphaMap(imgData);

  const gradMag = new Float32Array(size * size);
  for (let r = 1; r < size - 1; r++) {
    for (let col = 1; col < size - 1; col++) {
      const idx = r * size + col;
      const gx = alphas[idx + 1] - alphas[idx - 1];
      const gy = alphas[(r + 1) * size + col] - alphas[(r - 1) * size + col];
      gradMag[idx] = Math.sqrt(gx * gx + gy * gy);
    }
  }

  const template = { raw: imgData.data, alphas, gradMag, size };
  sizeCache.set(size, template);
  return template;
}

function removeWatermark(imageData, alphaMap, position, options = {}) {
  const { x, y, width, height } = position;
  const gain = Number.isFinite(options.alphaGain) && options.alphaGain > 0
    ? options.alphaGain
    : 1;

  const startRow = Math.max(0, -y);
  const endRow = Math.min(height, imageData.height - y);
  const startCol = Math.max(0, -x);
  const endCol = Math.min(width, imageData.width - x);

  for (let row = startRow; row < endRow; row++) {
    for (let col = startCol; col < endCol; col++) {
      const imgIdx = ((y + row) * imageData.width + (x + col)) * 4;
      const alphaIdx = row * width + col;

      let alpha = alphaMap[alphaIdx] * gain;
      if (alpha < ALPHA_THRESHOLD) continue;
      alpha = Math.min(alpha, MAX_ALPHA);

      for (let c = 0; c < 3; c++) {
        const watermarked = imageData.data[imgIdx + c];
        const original = (watermarked - alpha * LOGO_VALUE) / (1.0 - alpha);
        imageData.data[imgIdx + c] = Math.max(0, Math.min(255, Math.round(original)));
      }
    }
  }
}

function getWatermarkInfo(width, height) {
  const minDim = Math.min(width, height);
  const ratio = minDim / 1536;
  const size = Math.max(16, Math.round(96 * ratio));
  const margin = Math.max(8, Math.round(64 * ratio));

  return {
    size,
    x: Math.max(0, width - margin - size),
    y: Math.max(0, height - margin - size),
    width: size,
    height: size,
  };
}

function getRoi(width, height, wm) {
  const pad = Math.round(wm.size * 0.6);
  const rx = Math.max(0, Math.min(width - 1, wm.x - pad));
  const ry = Math.max(0, Math.min(height - 1, wm.y - pad));
  const rw = Math.max(1, Math.min(width - rx, wm.width + pad * 2));
  const rh = Math.max(1, Math.min(height - ry, wm.height + pad * 2));
  return { x: rx, y: ry, width: rw, height: rh };
}

function resolveBox(base, width, height, opts = {}) {
  const sizeScale = opts.sizeScale || 1;
  const size = Math.max(8, Math.min(Math.round(base.size * sizeScale), Math.min(width, height)));
  const x = Math.max(0, Math.min(base.x + Math.round(opts.offsetX || 0), width - size));
  const y = Math.max(0, Math.min(base.y + Math.round(opts.offsetY || 0), height - size));
  return { size, x, y, width: size, height: size };
}

function buildAlpha(bgSource, roi, wm, gain) {
  const count = roi.width * roi.height;
  const alphaMap = new Float32Array(count);
  if (!(gain > 0)) return alphaMap;

  const offX = wm.x - roi.x;
  const offY = wm.y - roi.y;
  const { alphas } = getAlphaTemplateData(bgSource, wm.size);

  for (let row = 0; row < wm.size; row++) {
    for (let col = 0; col < wm.size; col++) {
      const ri = (offY + row) * roi.width + (offX + col);
      if (ri < 0 || ri >= count) continue;
      const a = alphas[row * wm.size + col] * gain;
      alphaMap[ri] = a > 0 ? Math.min(a, MAX_ALPHA) : 0;
    }
  }
  return alphaMap;
}

function cleanFrame(bgSource, imageData, width, height, base, opts = {}) {
  const wm = resolveBox(base, width, height, opts);
  const roi = getRoi(width, height, wm);
  const gain = opts.gain ?? 1;
  if (gain > 0) {
    const { alphas } = getAlphaTemplateData(bgSource, wm.size);
    removeWatermark(imageData, alphas, wm, { alphaGain: gain });
  }
  return { wm, roi };
}

/**
 * Deterministic radial surround-ring patch interpolation for solid/opaque overlays.
 * Samples clean border pixels around `box` and blends inward with soft edge feathering.
 */
function applySmartPatch(imageData, box) {
  const { width: imgW, height: imgH, data } = imageData;
  const bx = Math.max(0, Math.min(imgW - 1, Math.round(box.x)));
  const by = Math.max(0, Math.min(imgH - 1, Math.round(box.y)));
  const bw = Math.max(1, Math.min(imgW - bx, Math.round(box.width)));
  const bh = Math.max(1, Math.min(imgH - by, Math.round(box.height)));

  const hasTop = by > 0;
  const hasBottom = by + bh < imgH;
  const hasLeft = bx > 0;
  const hasRight = bx + bw < imgW;
  if (!hasTop && !hasBottom && !hasLeft && !hasRight) return;

  const topY = Math.max(0, by - 2);
  const botY = Math.min(imgH - 1, by + bh + 1);
  const leftX = Math.max(0, bx - 2);
  const rightX = Math.min(imgW - 1, bx + bw + 1);

  const origCopy = new Uint8ClampedArray(bw * bh * 4);
  for (let row = 0; row < bh; row++) {
    const srcStart = ((by + row) * imgW + bx) * 4;
    origCopy.set(data.subarray(srcStart, srcStart + bw * 4), row * bw * 4);
  }

  const feather = Math.max(1, Math.min(4, Math.round(Math.min(bw, bh) * 0.08)));

  for (let row = 0; row < bh; row++) {
    const py = by + row;
    const dTop = row + 1;
    const dBot = bh - row;

    for (let col = 0; col < bw; col++) {
      const px = bx + col;
      const dLeft = col + 1;
      const dRight = bw - col;

      let wSum = 0;
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;

      const addSample = (sx, sy, dist) => {
        const w = 1 / (dist * dist + 1);
        const idx = (sy * imgW + sx) * 4;
        rAcc += data[idx] * w;
        gAcc += data[idx + 1] * w;
        bAcc += data[idx + 2] * w;
        wSum += w;
      };

      if (hasTop) addSample(px, topY, dTop);
      if (hasBottom) addSample(px, botY, dBot);
      if (hasLeft) addSample(leftX, py, dLeft);
      if (hasRight) addSample(rightX, py, dRight);

      if (hasTop && hasLeft) addSample(leftX, topY, Math.hypot(dLeft, dTop));
      if (hasTop && hasRight) addSample(rightX, topY, Math.hypot(dRight, dTop));
      if (hasBottom && hasLeft) addSample(leftX, botY, Math.hypot(dLeft, dBot));
      if (hasBottom && hasRight) addSample(rightX, botY, Math.hypot(dRight, dBot));

      if (wSum <= 0) continue;

      const edgeDist = Math.min(
        hasTop ? row : bw,
        hasBottom ? (bh - 1 - row) : bw,
        hasLeft ? col : bh,
        hasRight ? (bw - 1 - col) : bh
      );
      const blend = edgeDist < feather ? (edgeDist + 1) / (feather + 1) : 1;

      const dstIdx = (py * imgW + px) * 4;
      const srcIdx = (row * bw + col) * 4;
      const pr = rAcc / wSum;
      const pg = gAcc / wSum;
      const pb = bAcc / wSum;

      data[dstIdx] = Math.round(origCopy[srcIdx] * (1 - blend) + pr * blend);
      data[dstIdx + 1] = Math.round(origCopy[srcIdx + 1] * (1 - blend) + pg * blend);
      data[dstIdx + 2] = Math.round(origCopy[srcIdx + 2] * (1 - blend) + pb * blend);
    }
  }
}

function applyRemovalToImageData(bgSource, imageData, width, height, base, opts = {}) {
  const wm = resolveBox(base, width, height, opts);
  const roi = getRoi(width, height, wm);
  const mode = opts.mode || 'alpha';
  const gain = opts.gain ?? 1;

  if (mode === 'inpaint') {
    applySmartPatch(imageData, wm);
  } else if (gain > 0) {
    const effectiveGain = mode === 'deep' ? gain * 1.18 : gain;
    const { alphas } = getAlphaTemplateData(bgSource, wm.size);
    removeWatermark(imageData, alphas, wm, { alphaGain: effectiveGain });
  }

  return { wm, roi };
}

// Inline Base64 Reference Images (guarantees zero CORS/Tainted Canvas errors when double clicked)
const BG_48_BASE64 = "data:image/png;base64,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";
const BG_96_BASE64 = "data:image/png;base64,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";

// ── 2. WatermarkEngine Class ──
class WatermarkEngine {
  constructor(bg48, bg96) {
    this.bg48 = bg48;
    this.bg96 = bg96;
  }

  static async create() {
    const loadImage = (src) => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = (e) => reject(e);
      img.src = src;
    });

    try {
      const [bg48, bg96] = await Promise.all([
        loadImage(BG_48_BASE64),
        loadImage(BG_96_BASE64)
      ]);
      return new WatermarkEngine(bg48, bg96);
    } catch (e) {
      console.error("Failed to load watermark background assets.", e);
      throw e;
    }
  }

  getWatermarkInfo(width, height) {
    return getWatermarkInfo(width, height);
  }

  getTemplateForSize(size) {
    return size <= 48 && this.bg48 ? this.bg48 : this.bg96;
  }
}

// ── 3. ZIP Archive Builder (ZIP32 Store Mode) ──
const ZIP_MAX_TOTAL_BYTES = 150 * 1024 * 1024;      // 150 MB safe browser limit (default)
const ZIP_MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024;  // 50 MB safe single file limit (default)
const ZIP32_LIMIT = 0xFFFFFFFF;                      // 4,294,967,295 bytes (values >= ZIP32_LIMIT require ZIP64)
const ZIP32_MAX_ENTRIES = 0xFFFF - 1;                // 65,534 files (0xFFFF in 16-bit fields indicates ZIP64)

// Precomputed IEEE 802.3 CRC-32 table (polynomial 0xEDB88320)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * Calculates standard CRC-32 checksum of a byte buffer.
 * @param {Uint8Array} uint8Array
 * @returns {number} 32-bit unsigned integer
 */
function calculateCrc32(uint8Array) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < uint8Array.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ uint8Array[i]) & 0xFF];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Encodes date and time into MS-DOS format for ZIP headers.
 * @param {Date} [date]
 * @returns {{ dosTime: number, dosDate: number }}
 */
function getDosDateTime(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = d.getSeconds();

  const dosTime = ((hours & 0x1F) << 11) | ((minutes & 0x3F) << 5) | ((seconds >> 1) & 0x1F);
  const dosDate = (((year - 1980) & 0x7F) << 9) | ((month & 0x0F) << 5) | (day & 0x1F);
  return { dosTime, dosDate };
}

/**
 * Normalizes a filename to ensure safe filesystem characters,
 * prefixes with "clean_", forces a .png extension, and ensures unique names within the archive.
 * @param {string} rawName
 * @param {Set<string>} usedNamesSet
 * @returns {string} Unique sanitized filename
 */
function generateUniqueCleanName(rawName, usedNamesSet, ext = 'png') {
  let name = (typeof rawName === 'string' ? rawName : '').trim();
  if (!name) name = 'image';

  // Strip path traversal attempts and forbidden filesystem characters
  name = name.replace(/[/\\:*?"<>|\x00-\x1F]/g, '_').trim();
  // Strip existing extension
  name = name.replace(/\.[^/.]+$/, '').trim();
  if (!name || name === '.' || name === '..') name = 'image';

  const safeExt = (typeof ext === 'string' && /^[a-z0-9]+$/i.test(ext.trim()))
    ? ext.trim().toLowerCase()
    : 'png';

  const baseName = name.startsWith('clean_') ? name : `clean_${name}`;
  let candidate = `${baseName}.${safeExt}`;
  let counter = 2;
  while (usedNamesSet.has(candidate.toLowerCase())) {
    candidate = `${baseName}_${counter}.${safeExt}`;
    counter++;
  }
  usedNamesSet.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Normalizes a filename to ensure safe filesystem characters,
 * forces a .png extension, and ensures unique names within the archive.
 * @param {string} rawName
 * @param {Set<string>} usedNamesSet
 * @returns {string} Unique sanitized filename
 */
function generateUniqueZipName(rawName, usedNamesSet) {
  return generateUniqueCleanName(rawName, usedNamesSet);
}

/**
 * Builds a valid, standard PKZIP-compliant ZIP32 archive in Store mode (method 0).
 *
 * @param {Array<{ name: string, blob: Blob | Uint8Array | ArrayBuffer, size?: number }>} fileEntries
 * @param {Object} [options]
 * @param {Date} [options.date]
 * @param {number} [options.maxTotalBytes]
 * @param {number} [options.maxSingleFileBytes]
 * @returns {Promise<Blob>}
 */
async function createZipArchiveBlob(fileEntries, options = {}) {
  if (!Array.isArray(fileEntries) || fileEntries.length === 0) {
    throw new Error('ZIP creation failed: Input is empty. No files provided to package.');
  }

  // ZIP32 entry count validation
  if (fileEntries.length > ZIP32_MAX_ENTRIES) {
    throw new Error(`ZIP creation failed: Entry count (${fileEntries.length}) exceeds standard ZIP32 limit (${ZIP32_MAX_ENTRIES} files) and requires ZIP64, which is not supported.`);
  }

  const maxTotal = options.maxTotalBytes ?? ZIP_MAX_TOTAL_BYTES;
  const maxSingle = options.maxSingleFileBytes ?? ZIP_MAX_SINGLE_FILE_BYTES;
  const { dosTime, dosDate } = getDosDateTime(options.date);

  // ── Phase 1: Pre-Allocation Validation ──
  // Inspect declared sizes BEFORE allocating any memory or calling arrayBuffer()
  let expectedTotalDataBytes = 0;
  for (let index = 0; index < fileEntries.length; index++) {
    const entry = fileEntries[index];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`ZIP creation failed: Entry at index ${index} is invalid.`);
    }

    const raw = entry.blob !== undefined ? entry.blob : entry.data;
    let declaredSize = -1;

    const typeTag = Object.prototype.toString.call(raw);
    const isBlob = (typeof Blob !== 'undefined' && raw instanceof Blob) || typeTag === '[object Blob]' || typeTag === '[object File]';
    const isArrayBuffer = (typeof ArrayBuffer !== 'undefined' && raw instanceof ArrayBuffer) || typeTag === '[object ArrayBuffer]';
    const isUint8Array = (typeof Uint8Array !== 'undefined' && raw instanceof Uint8Array) || typeTag === '[object Uint8Array]';

    if (isBlob) {
      declaredSize = raw.size;
    } else if (isArrayBuffer || isUint8Array) {
      declaredSize = raw.byteLength;
    } else {
      throw new Error(`ZIP creation failed: File "${entry.name || index}" contains an unsupported input type. Only Blob, Uint8Array, and ArrayBuffer are supported.`);
    }

    if (typeof declaredSize !== 'number' || !Number.isFinite(declaredSize) || declaredSize < 0) {
      throw new Error(`ZIP creation failed: File "${entry.name || index}" does not have a valid detectable size.`);
    }

    // 1a. Validate ZIP32 single-file limit
    if (declaredSize >= ZIP32_LIMIT) {
      throw new Error(`ZIP creation failed: File "${entry.name || index}" size (${declaredSize} bytes) requires ZIP64, which is not supported.`);
    }

    // 1b. Validate practical single-file limit
    if (declaredSize > maxSingle) {
      const mb = (declaredSize / (1024 * 1024)).toFixed(1);
      const limitMb = (maxSingle / (1024 * 1024)).toFixed(0);
      throw new Error(`ZIP creation failed: File "${entry.name || index}" is ${mb} MB, which exceeds the safe single-file limit of ${limitMb} MB.`);
    }

    expectedTotalDataBytes += declaredSize;
  }

  // 1c. Validate practical total batch size
  if (expectedTotalDataBytes > maxTotal) {
    const mb = (expectedTotalDataBytes / (1024 * 1024)).toFixed(1);
    const limitMb = (maxTotal / (1024 * 1024)).toFixed(0);
    throw new Error(`ZIP creation failed: Total batch size reached ${mb} MB, exceeding the safe browser memory limit of ${limitMb} MB.`);
  }

  // 1d. Validate ZIP32 expected data total
  if (expectedTotalDataBytes >= ZIP32_LIMIT) {
    throw new Error(`ZIP creation failed: Total uncompressed data (${expectedTotalDataBytes} bytes) requires ZIP64, which is not supported.`);
  }

  // ── Phase 2: Binary Assembly & Field Validation ──
  const usedNamesSet = new Set();
  const localChunks = [];
  const centralChunks = [];
  let currentOffset = 0;

  for (let index = 0; index < fileEntries.length; index++) {
    const entry = fileEntries[index];
    const raw = entry.blob !== undefined ? entry.blob : entry.data;

    const typeTag = Object.prototype.toString.call(raw);
    const isBlob = (typeof Blob !== 'undefined' && raw instanceof Blob) || typeTag === '[object Blob]' || typeTag === '[object File]';
    const isArrayBuffer = (typeof ArrayBuffer !== 'undefined' && raw instanceof ArrayBuffer) || typeTag === '[object ArrayBuffer]';
    const isUint8Array = (typeof Uint8Array !== 'undefined' && raw instanceof Uint8Array) || typeTag === '[object Uint8Array]';

    // Read binary data
    let data;
    if (isUint8Array) {
      data = raw;
    } else if (isArrayBuffer) {
      data = new Uint8Array(raw);
    } else if (isBlob) {
      const buf = await raw.arrayBuffer();
      data = new Uint8Array(buf);
    } else {
      throw new Error(`ZIP creation failed: File "${entry.name || index}" contains an unsupported input type.`);
    }

    const dataLength = data.byteLength;

    // Strict ZIP32 local offset check before writing header
    if (currentOffset >= ZIP32_LIMIT) {
      throw new Error(`ZIP creation failed: Local header offset (${currentOffset} bytes) requires ZIP64, which is not supported.`);
    }

    // Deduplicate and encode filename with UTF-8
    const uniqueName = generateUniqueZipName(entry.name, usedNamesSet);
    const nameBytes = new TextEncoder().encode(uniqueName);
    if (nameBytes.length > 0xFFFF) {
      throw new Error(`ZIP creation failed: Filename "${uniqueName}" exceeds maximum 16-bit length (65535 bytes).`);
    }

    const checksum = calculateCrc32(data);

    // ── Local File Header (30 bytes + name length) ──
    const lfh = new DataView(new ArrayBuffer(30));
    lfh.setUint32(0, 0x04034b50, true);
    lfh.setUint16(4, 20, true);
    lfh.setUint16(6, 0x0800, true); // Bit 11: UTF-8 filename
    lfh.setUint16(8, 0, true);      // Method: 0 (Store)
    lfh.setUint16(10, dosTime, true);
    lfh.setUint16(12, dosDate, true);
    lfh.setUint32(14, checksum, true);
    lfh.setUint32(18, dataLength, true);
    lfh.setUint32(22, dataLength, true);
    lfh.setUint16(26, nameBytes.length, true);
    lfh.setUint16(28, 0, true);

    localChunks.push(lfh.buffer, nameBytes, data);

    // ── Central Directory File Header (46 bytes + name length) ──
    const cdfh = new DataView(new ArrayBuffer(46));
    cdfh.setUint32(0, 0x02014b50, true);
    cdfh.setUint16(4, 20, true);
    cdfh.setUint16(6, 20, true);
    cdfh.setUint16(8, 0x0800, true);
    cdfh.setUint16(10, 0, true);
    cdfh.setUint16(12, dosTime, true);
    cdfh.setUint16(14, dosDate, true);
    cdfh.setUint32(16, checksum, true);
    cdfh.setUint32(20, dataLength, true);
    cdfh.setUint32(24, dataLength, true);
    cdfh.setUint16(28, nameBytes.length, true);
    cdfh.setUint16(30, 0, true);
    cdfh.setUint16(32, 0, true);
    cdfh.setUint16(34, 0, true);
    cdfh.setUint16(36, 0, true);
    cdfh.setUint32(38, 0, true);
    cdfh.setUint32(42, currentOffset, true);

    centralChunks.push(cdfh.buffer, nameBytes);

    currentOffset += 30 + nameBytes.length + dataLength;
  }

  const cdSize = centralChunks.reduce((acc, chunk) => acc + chunk.byteLength, 0);

  // ── Validate Central Directory & Final Layout ──
  if (cdSize >= ZIP32_LIMIT) {
    throw new Error(`ZIP creation failed: Central directory size (${cdSize} bytes) requires ZIP64, which is not supported.`);
  }

  if (currentOffset >= ZIP32_LIMIT) {
    throw new Error(`ZIP creation failed: Central directory offset (${currentOffset} bytes) requires ZIP64, which is not supported.`);
  }

  const totalArchiveSize = currentOffset + cdSize + 22;
  if (totalArchiveSize >= ZIP32_LIMIT) {
    throw new Error(`ZIP creation failed: Total archive layout size (${totalArchiveSize} bytes) requires ZIP64, which is not supported.`);
  }

  // ── End of Central Directory Record (22 bytes) ──
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(4, 0, true);
  eocd.setUint16(6, 0, true);
  eocd.setUint16(8, fileEntries.length, true);
  eocd.setUint16(10, fileEntries.length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, currentOffset, true);
  eocd.setUint16(20, 0, true);

  return new Blob([...localChunks, ...centralChunks, eocd.buffer], {
    type: 'application/zip'
  });
}

// Expose on window for independent testability and controller access
if (typeof window !== 'undefined') {
  window.calculateCrc32 = calculateCrc32;
  window.getDosDateTime = getDosDateTime;
  window.generateUniqueZipName = generateUniqueZipName;
  window.generateUniqueCleanName = generateUniqueCleanName;
  window.createZipArchiveBlob = createZipArchiveBlob;
  window.WatermarkEngine = WatermarkEngine;
  window.applySmartPatch = applySmartPatch;
  window.applyRemovalToImageData = applyRemovalToImageData;
}

// ── 4. App Controller & Event Handlers ──
let watermarkEngine = null;

function getAdaptiveImagePreset(presetKey, width = 1536, height = 1536) {
  if (presetKey === 'classic') {
    return { gain: 1.0, offsetX: 0, offsetY: 0, sizeScale: 1.0 };
  }
  const minDim = Math.min(width, height || width);
  const scaleRatio = Math.max(0.25, Math.min(1.5, minDim / 1536));
  const adaptiveOffset = Math.round(-128 * scaleRatio);
  return {
    gain: 0.6,
    offsetX: adaptiveOffset,
    offsetY: adaptiveOffset,
    sizeScale: 1.0
  };
}

// ── Advanced Watermark Auto-Detection System (Fused Multi-Scale, Gradient & Dual-Polarity) ──

function evaluateCandidateMatch(imageData, width, height, bgSource, box) {
  const { x, y, size } = box;
  if (x < 0 || y < 0 || x + size > width || y + size > height || size <= 0) {
    return { score: -1, variance: 0 };
  }

  const template = getAlphaTemplateData(bgSource, size);
  const { alphas, gradMag } = template;

  let sumL = 0, sumA = 0;
  let sumL2 = 0, sumA2 = 0;
  let sumLA = 0;

  let sumInvL = 0;
  let sumInvL2 = 0;
  let sumInvLA = 0;

  let sumG = 0, sumGA = 0;
  let sumG2 = 0, sumGA2 = 0;
  let sumGGA = 0;

  let n = 0;
  let nGrad = 0;

  const step = size > 80 ? 2 : 1;

  for (let r = 0; r < size; r += step) {
    const imgRow = y + r;
    for (let col = 0; col < size; col += step) {
      const imgCol = x + col;
      const imgIdx = (imgRow * width + imgCol) * 4;
      const alphaIdx = r * size + col;

      const rVal = imageData.data[imgIdx];
      const gVal = imageData.data[imgIdx + 1];
      const bVal = imageData.data[imgIdx + 2];
      const lum = 0.299 * rVal + 0.587 * gVal + 0.114 * bVal;
      const invLum = 255.0 - lum;
      const alpha = alphas[alphaIdx];

      sumL += lum;
      sumA += alpha;
      sumL2 += lum * lum;
      sumA2 += alpha * alpha;
      sumLA += lum * alpha;

      sumInvL += invLum;
      sumInvL2 += invLum * invLum;
      sumInvLA += invLum * alpha;
      n++;

      // Gradient analysis (high-frequency diamond sparkle edges)
      if (r > 0 && r < size - 1 && col > 0 && col < size - 1 && imgRow > 0 && imgRow < height - 1 && imgCol > 0 && imgCol < width - 1) {
        const leftIdx = (imgRow * width + (imgCol - 1)) * 4;
        const rightIdx = (imgRow * width + (imgCol + 1)) * 4;
        const upIdx = ((imgRow - 1) * width + imgCol) * 4;
        const downIdx = ((imgRow + 1) * width + imgCol) * 4;

        const lumLeft = 0.299 * imageData.data[leftIdx] + 0.587 * imageData.data[leftIdx + 1] + 0.114 * imageData.data[leftIdx + 2];
        const lumRight = 0.299 * imageData.data[rightIdx] + 0.587 * imageData.data[rightIdx + 1] + 0.114 * imageData.data[rightIdx + 2];
        const lumUp = 0.299 * imageData.data[upIdx] + 0.587 * imageData.data[upIdx + 1] + 0.114 * imageData.data[upIdx + 2];
        const lumDown = 0.299 * imageData.data[downIdx] + 0.587 * imageData.data[downIdx + 1] + 0.114 * imageData.data[downIdx + 2];

        const gx = lumRight - lumLeft;
        const gy = lumDown - lumUp;
        const imgGrad = Math.sqrt(gx * gx + gy * gy);
        const aGrad = gradMag[alphaIdx];

        sumG += imgGrad;
        sumGA += aGrad;
        sumG2 += imgGrad * imgGrad;
        sumGA2 += aGrad * aGrad;
        sumGGA += imgGrad * aGrad;
        nGrad++;
      }
    }
  }

  if (n === 0) return { score: -1, variance: 0 };

  const meanL = sumL / n;
  const meanA = sumA / n;
  const varL = Math.max(0, sumL2 / n - meanL * meanL);
  const varA = Math.max(0, sumA2 / n - meanA * meanA);

  if (varA <= 0.0001) {
    return { score: 0, variance: varL };
  }

  // White polarity NCC
  let nccWhite = 0;
  if (varL > 0.5) {
    const covLA = sumLA / n - meanL * meanA;
    nccWhite = covLA / Math.sqrt(varL * varA);
  }

  // Dark polarity NCC (for bright white backgrounds)
  let nccDark = 0;
  const meanInvL = sumInvL / n;
  const varInvL = Math.max(0, sumInvL2 / n - meanInvL * meanInvL);
  if (varInvL > 0.5 && meanL > 160) {
    const covInvLA = sumInvLA / n - meanInvL * meanA;
    nccDark = covInvLA / Math.sqrt(varInvL * varA);
  }

  const nccLum = Math.max(nccWhite, nccDark);

  // Gradient edge NCC
  let nccGrad = 0;
  if (nGrad > 10) {
    const meanG = sumG / nGrad;
    const meanGA = sumGA / nGrad;
    const varG = Math.max(0, sumG2 / nGrad - meanG * meanG);
    const varGA = Math.max(0, sumGA2 / nGrad - meanGA * meanGA);
    if (varG > 0.5 && varGA > 0.0001) {
      const covGGA = sumGGA / nGrad - meanG * meanGA;
      nccGrad = Math.max(0, covGGA / Math.sqrt(varG * varGA));
    }
  }

  let fusedScore = (nccLum * 0.65) + (nccGrad * 0.35);
  if (varL < 20) {
    fusedScore = Math.max(fusedScore, (nccLum * 0.40) + (nccGrad * 0.60));
  }

  return { score: Math.max(0, fusedScore), variance: varL };
}

function createImageDetectionContext(width, height) {
  const minDim = Math.min(width, height);
  const baseRatio = minDim / 1536;
  const base = getWatermarkInfo(width, height);

  // Candidate Layout Families with Bayesian Priors:
  const layoutFamilies = [
    // 1. Gemini & Nano Banana Adaptive Inset (12.5% Inset)
    {
      presetKey: 'new',
      name: 'Gemini & Nano Banana (Adaptive)',
      baseSize: base.size,
      calcPos: (s) => {
        const m = Math.max(8, Math.round(192 * baseRatio));
        return { x: Math.max(0, width - m - s), y: Math.max(0, height - m - s) };
      },
      gain: 0.6,
      prior: 1.08
    },
    // 2. Classic Corner Adaptive (4.16% Margin)
    {
      presetKey: 'classic',
      name: 'Classic Corner (Adaptive)',
      baseSize: base.size,
      calcPos: (s) => {
        const m = Math.max(8, Math.round(64 * baseRatio));
        return { x: Math.max(0, width - m - s), y: Math.max(0, height - m - s) };
      },
      gain: 1.0,
      prior: 1.04
    },
    // 3. Fixed Standard (96px watermark regardless of crop/resize)
    {
      presetKey: 'new',
      name: 'Gemini & Nano Banana (Fixed 96px Inset)',
      baseSize: 96,
      calcPos: (s) => {
        const m = minDim >= 1400 ? 192 : Math.round(128 * Math.max(0.5, minDim / 1024));
        return { x: Math.max(0, width - m - s), y: Math.max(0, height - m - s) };
      },
      gain: 0.6,
      prior: 1.02
    },
    // 4. Fixed 96px Classic Corner
    {
      presetKey: 'classic',
      name: 'Classic Corner (Fixed 96px)',
      baseSize: 96,
      calcPos: (s) => {
        const m = minDim >= 1024 ? 64 : 32;
        return { x: Math.max(0, width - m - s), y: Math.max(0, height - m - s) };
      },
      gain: 1.0,
      prior: 1.01
    }
  ];

  // Multi-Scale search pyramid: 0.35x to 1.70x
  const scalePyramid = [0.35, 0.45, 0.55, 0.70, 0.85, 1.00, 1.15, 1.30, 1.50, 1.70];
  const coarseCandidates = [];
  for (const layout of layoutFamilies) {
    for (const scale of scalePyramid) {
      const s = Math.max(16, Math.min(Math.round(layout.baseSize * scale), Math.min(width, height) - 8));
      const pos = layout.calcPos(s);
      coarseCandidates.push({ layout, scale, box: { x: pos.x, y: pos.y, size: s } });
    }
  }

  return { base, baseRatio, coarseCandidates };
}

function createFineDetectionCandidates(bestMatch, width, height) {
  const maxDim = Math.min(width, height) - 8;
  const fineSizes = [
    Math.max(16, Math.round(bestMatch.size * 0.90)),
    Math.max(16, Math.round(bestMatch.size * 0.95)),
    bestMatch.size,
    Math.min(maxDim, Math.round(bestMatch.size * 1.05)),
    Math.min(maxDim, Math.round(bestMatch.size * 1.10))
  ];
  const uniqueSizes = [...new Set(fineSizes)];
  const candidates = [];

  const fineOffsets = [-12, -8, -4, -2, 0, 2, 4, 8, 12];
  for (const testSize of uniqueSizes) {
    for (const dy of fineOffsets) {
      for (const dx of fineOffsets) {
        const testX = Math.max(0, Math.min(width - testSize, bestMatch.x + dx));
        const testY = Math.max(0, Math.min(height - testSize, bestMatch.y + dy));
        candidates.push({ x: testX, y: testY, size: testSize });
      }
    }
  }
  return candidates;
}

function buildImageDetectionResult(bestMatch, refinedX, refinedY, refinedSize, refinedScore, base, width, height) {
  // Preserve refinedSize faithfully without artificial [0.5, 2.5] clamping or 2-decimal drift
  const minScale = Math.min(0.5, 8 / base.size);
  const maxScale = Math.max(2.5, Math.min(width, height) / base.size);
  const rawScale = refinedSize / base.size;
  const calculatedScale = Math.max(minScale, Math.min(maxScale, Number(rawScale.toFixed(4))));

  return {
    matchFound: refinedScore >= 0.10,
    score: Math.min(1.0, refinedScore),
    presetKey: bestMatch.layout.presetKey,
    name: `${bestMatch.layout.name} (${refinedSize}px)`,
    offsetX: refinedX - base.x,
    offsetY: refinedY - base.y,
    sizeScale: calculatedScale,
    gain: bestMatch.layout.gain || 0.6,
  };
}

function buildFallbackDetectionResult(baseRatio, bestScore) {
  const fallbackOffset = Math.round(-128 * baseRatio);
  return {
    matchFound: false,
    score: bestScore > 0 ? bestScore : 0,
    presetKey: 'new',
    name: 'Gemini & Nano Banana (Adaptive)',
    offsetX: fallbackOffset,
    offsetY: fallbackOffset,
    sizeScale: 1.0,
    gain: 0.6,
  };
}

function detectWatermarkCandidate(imageData, width, height, bgSource) {
  const ctx = createImageDetectionContext(width, height);
  let bestMatch = null;
  let bestScore = -1;

  for (const candidate of ctx.coarseCandidates) {
    const { score } = evaluateCandidateMatch(imageData, width, height, bgSource, candidate.box);
    const weightedScore = score * (candidate.layout.prior || 1.0);

    if (weightedScore > bestScore) {
      bestScore = weightedScore;
      bestMatch = {
        layout: candidate.layout,
        size: candidate.box.size,
        scale: candidate.scale,
        x: candidate.box.x,
        y: candidate.box.y,
        score: weightedScore
      };
    }
  }

  // Refinement: Joint 2D Position (±16px) and Scale fine-tuning (±10%)
  if (bestMatch && bestMatch.score > 0.05) {
    let refinedX = bestMatch.x;
    let refinedY = bestMatch.y;
    let refinedSize = bestMatch.size;
    let refinedScore = bestMatch.score;
    const prior = bestMatch.layout.prior || 1.0;

    for (const box of createFineDetectionCandidates(bestMatch, width, height)) {
      const { score } = evaluateCandidateMatch(imageData, width, height, bgSource, box);
      const weightedScore = score * prior;

      if (weightedScore > refinedScore) {
        refinedScore = weightedScore;
        refinedX = box.x;
        refinedY = box.y;
        refinedSize = box.size;
      }
    }

    return buildImageDetectionResult(bestMatch, refinedX, refinedY, refinedSize, refinedScore, ctx.base, width, height);
  }

  return buildFallbackDetectionResult(ctx.baseRatio, bestScore);
}

const yieldToMainThread = () => new Promise(resolve => setTimeout(resolve, 0));

async function detectWatermarkCandidateAsync(imageData, width, height, bgSource, options = {}) {
  const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : () => false;
  const sliceMs = Number.isFinite(options.sliceMs) && options.sliceMs > 0 ? options.sliceMs : 12;

  const ctx = createImageDetectionContext(width, height);
  let sliceStart = performance.now();
  let bestMatch = null;
  let bestScore = -1;

  for (const candidate of ctx.coarseCandidates) {
    if (shouldAbort()) return null;
    const { score } = evaluateCandidateMatch(imageData, width, height, bgSource, candidate.box);
    const weightedScore = score * (candidate.layout.prior || 1.0);

    if (weightedScore > bestScore) {
      bestScore = weightedScore;
      bestMatch = {
        layout: candidate.layout,
        size: candidate.box.size,
        scale: candidate.scale,
        x: candidate.box.x,
        y: candidate.box.y,
        score: weightedScore
      };
    }

    if (performance.now() - sliceStart >= sliceMs) {
      await yieldToMainThread();
      if (shouldAbort()) return null;
      sliceStart = performance.now();
    }
  }

  // Refinement: Joint 2D Position (±16px) and Scale fine-tuning (±10%)
  if (bestMatch && bestMatch.score > 0.05) {
    let refinedX = bestMatch.x;
    let refinedY = bestMatch.y;
    let refinedSize = bestMatch.size;
    let refinedScore = bestMatch.score;
    const prior = bestMatch.layout.prior || 1.0;

    for (const box of createFineDetectionCandidates(bestMatch, width, height)) {
      if (shouldAbort()) return null;
      const { score } = evaluateCandidateMatch(imageData, width, height, bgSource, box);
      const weightedScore = score * prior;

      if (weightedScore > refinedScore) {
        refinedScore = weightedScore;
        refinedX = box.x;
        refinedY = box.y;
        refinedSize = box.size;
      }

      if (performance.now() - sliceStart >= sliceMs) {
        await yieldToMainThread();
        if (shouldAbort()) return null;
        sliceStart = performance.now();
      }
    }

    return buildImageDetectionResult(bestMatch, refinedX, refinedY, refinedSize, refinedScore, ctx.base, width, height);
  }

  return buildFallbackDetectionResult(ctx.baseRatio, bestScore);
}

function initWipeStage(stageEl) {
  if (!stageEl) return;
  const range = stageEl.querySelector('.cm-wipe-range');
  const afterLayer = stageEl.querySelector('.cm-wipe-after');
  const divider = stageEl.querySelector('.cm-wipe-divider');
  const handle = stageEl.querySelector('.cm-wipe-handle');
  if (!range || !afterLayer) return;

  const update = (val) => {
    const pct = Math.max(0, Math.min(100, Number(val)));
    afterLayer.style.clipPath = `inset(0 0 0 ${pct}%)`;
    if (divider) divider.style.left = `${pct}%`;
    if (handle) handle.style.left = `${pct}%`;
  };

  range.addEventListener('input', (e) => update(e.target.value));
  update(range.value || 50);
}

function dismissBootLoader() {
  const bootEl = document.getElementById('app-boot-loader');
  if (!bootEl) return;
  requestAnimationFrame(() => {
    setTimeout(() => {
      bootEl.classList.add('is-ready');
      setTimeout(() => bootEl.classList.add('hidden'), 360);
    }, 180);
  });
}

let activeSmoothScrollRaf = null;
let smoothScrollCancelCleanup = null;

function cmSmoothScrollToY(targetY, durationOverride = null) {
  if (activeSmoothScrollRaf !== null) {
    cancelAnimationFrame(activeSmoothScrollRaf);
    activeSmoothScrollRaf = null;
  }
  if (smoothScrollCancelCleanup) {
    smoothScrollCancelCleanup();
    smoothScrollCancelCleanup = null;
  }

  const maxY = Math.max(
    0,
    (document.documentElement.scrollHeight || 0) - (window.innerHeight || document.documentElement.clientHeight || 0)
  );
  const clampedTarget = Math.max(0, Math.min(maxY, Number(targetY) || 0));
  const startY = window.pageYOffset || document.documentElement.scrollTop || 0;
  const delta = clampedTarget - startY;

  if (Math.abs(delta) < 2) {
    window.scrollTo(0, clampedTarget);
    return;
  }

  // Smooth, unhurried glide duration (780ms to 1350ms depending on distance)
  const duration = typeof durationOverride === 'number'
    ? Math.max(250, durationOverride)
    : Math.round(Math.min(1350, Math.max(780, 680 + Math.abs(delta) * 0.28)));

  let cancelled = false;
  const cancelOnUserInput = (ev) => {
    if (ev && ev.type === 'keydown') {
      const scrollKeys = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '];
      if (!scrollKeys.includes(ev.key)) return;
    }
    cancelled = true;
    if (activeSmoothScrollRaf !== null) {
      cancelAnimationFrame(activeSmoothScrollRaf);
      activeSmoothScrollRaf = null;
    }
    if (smoothScrollCancelCleanup) {
      smoothScrollCancelCleanup();
      smoothScrollCancelCleanup = null;
    }
  };

  window.addEventListener('wheel', cancelOnUserInput, { passive: true });
  window.addEventListener('touchstart', cancelOnUserInput, { passive: true });
  window.addEventListener('keydown', cancelOnUserInput, { passive: true });
  smoothScrollCancelCleanup = () => {
    window.removeEventListener('wheel', cancelOnUserInput);
    window.removeEventListener('touchstart', cancelOnUserInput);
    window.removeEventListener('keydown', cancelOnUserInput);
  };

  const startTime = performance.now();
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  const step = (now) => {
    if (cancelled) return;
    const elapsed = now - startTime;
    const t = Math.min(1, elapsed / duration);
    const eased = easeInOutCubic(t);
    window.scrollTo(0, Math.round(startY + delta * eased));
    if (t < 1) {
      activeSmoothScrollRaf = requestAnimationFrame(step);
    } else {
      activeSmoothScrollRaf = null;
      if (smoothScrollCancelCleanup) {
        smoothScrollCancelCleanup();
        smoothScrollCancelCleanup = null;
      }
    }
  };

  activeSmoothScrollRaf = requestAnimationFrame(step);
}
window.cmSmoothScrollToY = cmSmoothScrollToY;

function getStickyHeaderOffset(extra = 18) {
  const hdr = document.querySelector('.ub-header');
  const h = hdr ? hdr.getBoundingClientRect().height : 72;
  return Math.round(h + extra);
}

function smoothScrollTo(element, offset = null) {
  if (!element) return;
  setTimeout(() => {
    const useOffset = typeof offset === 'number' ? offset : getStickyHeaderOffset(18);
    const rect = element.getBoundingClientRect();
    const scrollTop = window.pageYOffset || document.documentElement.scrollTop || 0;
    const targetY = rect.top + scrollTop - useOffset;
    cmSmoothScrollToY(targetY);
  }, 80);
}

function initScrollAndNavAnimations() {
  // Ensure scroll progress bar exists across all pages
  let progressEl = document.getElementById('cm-scroll-progress');
  if (!progressEl) {
    progressEl = document.createElement('div');
    progressEl.id = 'cm-scroll-progress';
    progressEl.className = 'cm-scroll-progress';
    progressEl.setAttribute('aria-hidden', 'true');
    document.body.prepend(progressEl);
  }

  // Ensure back-to-top button exists across all pages
  let backToTopBtn = document.getElementById('cm-back-to-top');
  if (!backToTopBtn) {
    backToTopBtn = document.createElement('button');
    backToTopBtn.type = 'button';
    backToTopBtn.id = 'cm-back-to-top';
    backToTopBtn.className = 'cm-back-to-top';
    backToTopBtn.setAttribute('aria-label', 'Back to top');
    backToTopBtn.title = 'Back to top';
    backToTopBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>';
    document.body.appendChild(backToTopBtn);
  }

  backToTopBtn.addEventListener('click', () => {
    cmSmoothScrollToY(0);
  });

  // Auto-apply reveal classes to secondary page cards so every page animates smoothly
  document.querySelectorAll('.ub-page-banner, .content-article-card, .contact-form-container, .contact-sidebar, .about-feature-card').forEach((el) => {
    if (!el.classList.contains('cm-reveal')) {
      el.classList.add('cm-reveal');
    }
  });

  const revealEls = Array.from(document.querySelectorAll('.cm-reveal'));
  document.body.classList.add('cm-anim-ready');

  const revealVisibleNow = () => {
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    revealEls.forEach((el) => {
      if (el.classList.contains('is-visible')) return;
      const rect = el.getBoundingClientRect();
      if (rect.top <= vh * 0.94) {
        el.classList.add('is-visible');
      }
    });
  };

  if (typeof IntersectionObserver !== 'function') {
    revealEls.forEach((el) => el.classList.add('is-visible'));
  } else {
    revealVisibleNow();
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.08, rootMargin: '0px 0px -30px 0px' });

    revealEls.forEach((el) => {
      if (!el.classList.contains('is-visible')) {
        observer.observe(el);
      }
    });
  }

  // Before / After wipe sweep animation when user scrolls to comparison section
  const compareSection = document.getElementById('comparison');
  const compareRange = document.getElementById('hero-compare-range');
  let compareSwept = false;
  let userTouchedCompare = false;
  let isProgrammaticSweep = false;
  if (compareRange) {
    compareRange.addEventListener('pointerdown', () => { userTouchedCompare = true; }, { passive: true });
    compareRange.addEventListener('input', () => {
      if (!isProgrammaticSweep) userTouchedCompare = true;
    }, { passive: true });
  }

  const triggerCompareSweep = () => {
    if (compareSwept || userTouchedCompare || !compareSection || !compareRange) return;
    const rect = compareSection.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    if (rect.top <= vh * 0.8 && rect.bottom >= 80) {
      compareSwept = true;
      const startTime = performance.now();
      const duration = 1200;
      const step = (now) => {
        if (userTouchedCompare) return;
        const t = Math.min(1, (now - startTime) / duration);
        // Smooth sweep across the corner sparkle: 96% -> 72% -> 89%
        let val;
        if (t < 0.48) {
          const k = t / 0.48;
          val = 96 - 24 * (1 - Math.pow(1 - k, 3));
        } else {
          const k = (t - 0.48) / 0.52;
          val = 72 + 17 * (1 - Math.pow(1 - k, 3));
        }
        compareRange.value = String(Math.round(val));
        isProgrammaticSweep = true;
        compareRange.dispatchEvent(new Event('input'));
        isProgrammaticSweep = false;
        if (t < 1) {
          requestAnimationFrame(step);
        }
      };
      requestAnimationFrame(step);
    }
  };

  // Sticky header elevation + subtle hero parallax + scrollspy + progress bar
  const headerEl = document.querySelector('.ub-header');
  const navRailLinks = Array.from(document.querySelectorAll('.ub-nav-rail a[href^="#"]'));
  const trackedSections = navRailLinks
    .map((link) => {
      const id = (link.getAttribute('href') || '').slice(1);
      const sec = id ? document.getElementById(id) : null;
      return sec ? { id, sec, link } : null;
    })
    .filter(Boolean);

  const updateOnScroll = () => {
    const scrollTop = window.pageYOffset || document.documentElement.scrollTop || 0;
    const docHeight = Math.max(
      0,
      (document.documentElement.scrollHeight || 0) - (window.innerHeight || document.documentElement.clientHeight || 0)
    );
    const ratio = docHeight > 0 ? Math.min(1, Math.max(0, scrollTop / docHeight)) : 0;
    progressEl.style.transform = `scaleX(${ratio})`;
    backToTopBtn.classList.toggle('is-visible', scrollTop > 360);
    if (headerEl) {
      headerEl.classList.toggle('is-scrolled', scrollTop > 24);
    }

    // Subtle hero depth parallax during the top 650px of scroll
    const heroProgress = Math.min(1, Math.max(0, scrollTop / 650));
    document.documentElement.style.setProperty('--cm-hero-shift', `${(heroProgress * 18).toFixed(1)}px`);
    document.documentElement.style.setProperty('--cm-hero-shift-rev', `${(-heroProgress * 22).toFixed(1)}px`);

    revealVisibleNow();
    triggerCompareSweep();

    if (trackedSections.length > 0) {
      let currentId = trackedSections[0].id;
      const probeY = scrollTop + 160;
      if (docHeight > 0 && scrollTop >= docHeight - 60) {
        currentId = trackedSections[trackedSections.length - 1].id;
      } else {
        for (const item of trackedSections) {
          if (item.sec.offsetTop <= probeY) {
            currentId = item.id;
          }
        }
      }
      navRailLinks.forEach((lnk) => {
        const href = lnk.getAttribute('href') || '';
        lnk.classList.toggle('active', href === `#${currentId}`);
      });
    }
  };

  let scrollTicking = false;
  window.addEventListener('scroll', () => {
    if (scrollTicking) return;
    scrollTicking = true;
    requestAnimationFrame(() => {
      updateOnScroll();
      scrollTicking = false;
    });
  }, { passive: true });
  updateOnScroll();

  // Smooth cross-page navigation transitions (compatible with both HTTP and file://)
  window.addEventListener('pageshow', () => {
    document.body.classList.remove('cm-page-leaving');
  });

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!anchor) return;
    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (
      !rawHref ||
      rawHref.startsWith('mailto:') ||
      rawHref.startsWith('tel:') ||
      rawHref.startsWith('javascript:') ||
      anchor.hasAttribute('download') ||
      anchor.target === '_blank'
    ) {
      return;
    }

    // Smooth unhurried section scrolling for in-page anchor links
    const isHashOnly = rawHref.startsWith('#');
    const isSamePageHash = !isHashOnly && anchor.pathname === window.location.pathname && Boolean(anchor.hash);
    if (isHashOnly || isSamePageHash) {
      const hash = isHashOnly ? rawHref : anchor.hash;
      if (hash === '#') {
        e.preventDefault();
        cmSmoothScrollToY(0);
        return;
      }
      const targetId = decodeURIComponent(hash.slice(1));
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (targetEl) {
        e.preventDefault();
        const rect = targetEl.getBoundingClientRect();
        const scrollTop = window.pageYOffset || document.documentElement.scrollTop || 0;
        const targetY = rect.top + scrollTop - getStickyHeaderOffset(18);
        cmSmoothScrollToY(targetY);
        if (window.history && typeof window.history.pushState === 'function') {
          try {
            window.history.pushState(null, '', hash);
          } catch (err) {}
        }
        return;
      }
    }

    if (/^https?:\/\//i.test(rawHref) && anchor.origin !== window.location.origin) {
      return;
    }
    e.preventDefault();
    document.body.classList.add('cm-page-leaving');
    setTimeout(() => {
      window.location.href = anchor.href;
    }, 155);
  });
}

function init() {
  initScrollAndNavAnimations();
  initWipeStage(document.getElementById('hero-compare-stage'));
  initImageRemover();
  dismissBootLoader();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

function initImageRemover() {
  const SVG_ICONS = {
    scan: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="12" r="3"/></svg>',
    info: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    image: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
    clock: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    warn: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    close: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    download: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    sliders: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
    sparkle: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/></svg>',
    trash: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>'
  };

  const dropzone = document.getElementById('img-dropzone');
  const fileInput = document.getElementById('img-input');
  const resultsArea = document.getElementById('img-results');

  const studioLoadingEl = document.getElementById('studio-loading-screen');
  const studioLoadingTitle = document.getElementById('studio-loading-title');
  const studioLoadingSub = document.getElementById('studio-loading-sub');
  const studioLoadingSteps = document.getElementById('studio-loading-steps');

  const tunerContainer = document.getElementById('img-tuner-container');
  const mainCanvas = document.getElementById('img-main-canvas');
  const zoomCanvas = document.getElementById('img-zoom-canvas');
  const zoomCleanedCanvas = document.getElementById('img-zoom-cleaned-canvas');

  const sliderGain = document.getElementById('slider-img-gain');
  const sliderScale = document.getElementById('slider-img-scale');
  const sliderOffsetX = document.getElementById('slider-img-offset-x');
  const sliderOffsetY = document.getElementById('slider-img-offset-y');
  const gainGroup = document.getElementById('group-img-gain');

  const lblGain = document.getElementById('lbl-img-gain');
  const lblScale = document.getElementById('lbl-img-scale');
  const lblOffsetX = document.getElementById('lbl-img-offset-x');
  const lblOffsetY = document.getElementById('lbl-img-offset-y');

  const btnResetSliders = document.getElementById('btn-img-reset-sliders');
  const btnExport = document.getElementById('btn-img-export');
  const btnClearImage = document.getElementById('btn-img-clear');
  const btnBackToBatch = document.getElementById('btn-back-to-batch');
  const btnApplyPass = document.getElementById('btn-img-apply-pass');
  const btnUndoPass = document.getElementById('btn-img-undo-pass');
  const passCountPill = document.getElementById('img-pass-count');
  const exportFormatSelect = document.getElementById('select-export-format');

  const modeButtons = document.querySelectorAll('[data-remove-mode]');
  const cornerButtons = document.querySelectorAll('[data-corner]');

  // ── Batch UI Elements ──
  const batchContainer = document.getElementById('img-batch-container');
  const batchProgressTitle = document.getElementById('batch-progress-title');
  const batchProgressCount = document.getElementById('batch-progress-count');
  const batchProgressBar = document.getElementById('batch-progress-bar');
  const batchItemsList = document.getElementById('batch-items-list');
  const btnBatchDownloadZip = document.getElementById('btn-batch-download-zip');
  const btnBatchReset = document.getElementById('btn-batch-reset');
  const studioErrorDialog = document.getElementById('studio-error-dialog');
  const studioErrorTitle = document.getElementById('studio-error-title');
  const studioErrorMessage = document.getElementById('studio-error-message');
  const studioErrorSeconds = document.getElementById('studio-error-seconds');
  const studioErrorProgressBar = document.getElementById('studio-error-progress-bar');
  const studioErrorCloseBtn = document.getElementById('studio-error-close');
  const studioErrorDismissBtn = document.getElementById('studio-error-dismiss');
  const batchAlert = document.getElementById('img-batch-alert');
  const batchAlertText = document.getElementById('img-batch-alert-text');

  if (!dropzone || !fileInput) return;

  let currentFile = null;
  let currentPreviewFrame = null;
  let originalFrameData = null;
  let currentBase = null;
  let currentOriginalBitmap = null;
  let currentDetected = null;
  let isProcessing = false;
  let isExporting = false;
  let tunerRoiCanvas = null;
  let openedFromBatch = false;
  let editingBatchItemId = null;
  let editingBatchGen = null;
  let studioDirty = false;
  const passHistory = [];
  const passSettingsHistory = [];
  const activeSingleObjectUrls = new Set();

  function showStudioLoader(title, sub, activeStep = 'decode') {
    if (!studioLoadingEl) return;
    if (studioLoadingTitle) studioLoadingTitle.textContent = title;
    if (studioLoadingSub) studioLoadingSub.textContent = sub;
    if (studioLoadingSteps) {
      const order = ['decode', 'detect', 'render'];
      const activeIdx = order.indexOf(activeStep);
      studioLoadingSteps.querySelectorAll('.studio-step-pill').forEach((pill) => {
        const idx = order.indexOf(pill.dataset.step);
        pill.classList.toggle('done', idx >= 0 && idx < activeIdx);
        pill.classList.toggle('active', idx === activeIdx);
      });
    }
    studioLoadingEl.classList.remove('hidden');
  }

  function hideStudioLoader() {
    if (studioLoadingEl) studioLoadingEl.classList.add('hidden');
  }

  function revokeSingleObjectUrls() {
    activeSingleObjectUrls.forEach(url => {
      try { URL.revokeObjectURL(url); } catch (e) {}
    });
    activeSingleObjectUrls.clear();
  }

  function releaseSinglePreviewMemory() {
    revokeSingleObjectUrls();
    if (currentOriginalBitmap && typeof currentOriginalBitmap.close === 'function') {
      try { currentOriginalBitmap.close(); } catch (e) {}
    }
    currentOriginalBitmap = null;
    if (currentPreviewFrame) {
      currentPreviewFrame.imageData = null;
      currentPreviewFrame = null;
    }
    originalFrameData = null;
    passHistory.length = 0;
    passSettingsHistory.length = 0;
    studioDirty = false;
    if (tunerRoiCanvas) {
      tunerRoiCanvas.width = 0;
      tunerRoiCanvas.height = 0;
    }
    updatePassControls();
  }

  window.addEventListener('pagehide', releaseSinglePreviewMemory);

  const currentSettings = {
    gain: 0.6,
    offsetX: -128,
    offsetY: -128,
    sizeScale: 1,
    mode: 'alpha',
    corner: 'br',
    presetKey: 'new'
  };

  let loaderEl = dropzone.querySelector('.dropzone-loader');

  function setDropzoneLoading(loading, message = 'Processing image...') {
    isProcessing = loading;
    if (loading) {
      dropzone.classList.add('loading');
      if (!loaderEl) {
        loaderEl = document.createElement('div');
        loaderEl.className = 'dropzone-loader';
        loaderEl.innerHTML = `
          <div class="dropzone-spinner"></div>
          <p class="dropzone-title"></p>
          <p class="dropzone-sub">Running local pixel analysis...</p>
        `;
        dropzone.appendChild(loaderEl);
      }
      const titleEl = loaderEl.querySelector('.dropzone-title');
      if (titleEl) titleEl.textContent = message;
      loaderEl.classList.remove('hidden');

      Array.from(dropzone.children).forEach(child => {
        if (child !== fileInput && child !== loaderEl) {
          child.classList.add('hidden');
        }
      });
    } else {
      dropzone.classList.remove('loading');
      if (loaderEl) {
        loaderEl.classList.add('hidden');
      }
      Array.from(dropzone.children).forEach(child => {
        if (child !== fileInput && child !== loaderEl) {
          child.classList.remove('hidden');
        }
      });
    }
  }

  function updatePassControls() {
    const count = passHistory.length;
    if (passCountPill) {
      passCountPill.textContent = `${count} ${count === 1 ? 'Pass' : 'Passes'} Applied`;
    }
    if (btnUndoPass) {
      btnUndoPass.disabled = count === 0;
    }
  }

  function updateSliderLabels() {
    if (lblGain) lblGain.textContent = `${currentSettings.gain.toFixed(2)}x`;
    if (lblScale) lblScale.textContent = `${currentSettings.sizeScale.toFixed(2)}x`;
    if (lblOffsetX) lblOffsetX.textContent = `${currentSettings.offsetX}px`;
    if (lblOffsetY) lblOffsetY.textContent = `${currentSettings.offsetY}px`;
  }

  function syncOffsetSliderBounds(w, h) {
    if (sliderOffsetX) {
      sliderOffsetX.min = String(-w);
      sliderOffsetX.max = String(w);
      sliderOffsetX.value = String(currentSettings.offsetX);
    }
    if (sliderOffsetY) {
      sliderOffsetY.min = String(-h);
      sliderOffsetY.max = String(h);
      sliderOffsetY.value = String(currentSettings.offsetY);
    }
  }

  function updateDetectBadge() {
    const badgeEl = document.getElementById('img-detect-badge');
    if (!badgeEl) return;
    if (currentDetected) {
      if (currentDetected.matchFound) {
        badgeEl.className = 'detect-badge';
        badgeEl.innerHTML = `${SVG_ICONS.scan} <span>Watermark detected (${Math.round(currentDetected.score * 100)}% confidence) — ready to clean</span>`;
        badgeEl.classList.remove('hidden');
      } else {
        badgeEl.className = 'detect-badge warning';
        badgeEl.innerHTML = `${SVG_ICONS.info} <span>Custom mode ready — click anywhere or pick a corner to clean</span>`;
        badgeEl.classList.remove('hidden');
      }
    } else {
      badgeEl.classList.add('hidden');
    }
  }

  function setRemovalMode(mode, markDirty = true) {
    currentSettings.mode = mode || 'alpha';
    modeButtons.forEach(b => b.classList.toggle('active', b.dataset.removeMode === currentSettings.mode));
    if (gainGroup) {
      gainGroup.classList.toggle('is-dimmed', currentSettings.mode === 'inpaint');
    }
    if (markDirty) studioDirty = true;
    renderTuner();
  }

  function snapToCorner(corner, markDirty = true) {
    if (!currentPreviewFrame || !currentBase) return;
    const { width: w, height: h } = currentPreviewFrame;
    const minDim = Math.min(w, h);
    const ratio = minDim / 1536;
    const wmSize = Math.max(8, Math.min(Math.round(currentBase.size * (currentSettings.sizeScale || 1)), minDim));
    const margin = currentSettings.presetKey === 'classic'
      ? Math.max(8, Math.round(64 * ratio))
      : Math.max(8, Math.round(192 * ratio));

    let tx = currentBase.x;
    let ty = currentBase.y;
    if (corner === 'br') {
      tx = Math.max(0, w - margin - wmSize);
      ty = Math.max(0, h - margin - wmSize);
    } else if (corner === 'bl') {
      tx = Math.min(w - wmSize, margin);
      ty = Math.max(0, h - margin - wmSize);
    } else if (corner === 'tr') {
      tx = Math.max(0, w - margin - wmSize);
      ty = Math.min(h - wmSize, margin);
    } else if (corner === 'tl') {
      tx = Math.min(w - wmSize, margin);
      ty = Math.min(h - wmSize, margin);
    }

    currentSettings.corner = corner;
    currentSettings.offsetX = Math.round(tx - currentBase.x);
    currentSettings.offsetY = Math.round(ty - currentBase.y);
    cornerButtons.forEach(b => b.classList.toggle('active', b.dataset.corner === corner));
    if (markDirty) studioDirty = true;
    syncOffsetSliderBounds(w, h);
    updateSliderLabels();
    renderTuner();
  }

  function syncControlsToSettings() {
    const w = currentPreviewFrame ? currentPreviewFrame.width : 1536;
    const h = currentPreviewFrame ? currentPreviewFrame.height : 1536;
    syncOffsetSliderBounds(w, h);
    if (sliderGain) sliderGain.value = String(currentSettings.gain);
    if (sliderScale) {
      sliderScale.min = String(Math.min(0.5, Math.floor(currentSettings.sizeScale * 20) / 20));
      sliderScale.max = String(Math.max(2.0, Math.ceil(currentSettings.sizeScale * 20) / 20));
      sliderScale.step = '0.01';
      sliderScale.value = String(currentSettings.sizeScale);
    }

    document.querySelectorAll('#panel-image .btn-preset').forEach(b => {
      b.classList.toggle('active', b.dataset.preset === currentSettings.presetKey);
    });
    modeButtons.forEach(b => b.classList.toggle('active', b.dataset.removeMode === currentSettings.mode));
    cornerButtons.forEach(b => b.classList.toggle('active', b.dataset.corner === currentSettings.corner));
    if (gainGroup) gainGroup.classList.toggle('is-dimmed', currentSettings.mode === 'inpaint');

    updateSliderLabels();
    updateDetectBadge();
    updatePassControls();
    renderTuner();
  }

  function applyAutoSettings(markDirty = false) {
    const w = currentPreviewFrame ? currentPreviewFrame.width : 1536;
    const h = currentPreviewFrame ? currentPreviewFrame.height : 1536;

    let p;
    if (currentDetected) {
      p = {
        gain: currentDetected.gain,
        offsetX: currentDetected.offsetX,
        offsetY: currentDetected.offsetY,
        sizeScale: currentDetected.sizeScale,
        presetKey: currentDetected.presetKey || 'new'
      };
    } else {
      const preset = getAdaptiveImagePreset('new', w, h);
      p = { ...preset, presetKey: 'new' };
    }
    Object.assign(currentSettings, p, { mode: 'alpha', corner: 'br' });
    if (markDirty) studioDirty = true;
    syncControlsToSettings();
  }

  modeButtons.forEach(btn => {
    btn.addEventListener('click', () => setRemovalMode(btn.dataset.removeMode));
  });

  cornerButtons.forEach(btn => {
    btn.addEventListener('click', () => snapToCorner(btn.dataset.corner));
  });

  const imgPresetButtons = document.querySelectorAll('#panel-image .btn-preset');
  imgPresetButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      imgPresetButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const presetKey = btn.dataset.preset;
      currentSettings.presetKey = presetKey;
      const w = currentPreviewFrame ? currentPreviewFrame.width : 1536;
      const h = currentPreviewFrame ? currentPreviewFrame.height : 1536;
      const p = getAdaptiveImagePreset(presetKey, w, h);
      Object.assign(currentSettings, p, { corner: 'br' });
      cornerButtons.forEach(b => b.classList.toggle('active', b.dataset.corner === 'br'));
      studioDirty = true;
      syncOffsetSliderBounds(w, h);
      if (sliderGain) sliderGain.value = String(currentSettings.gain);
      if (sliderScale) sliderScale.value = String(currentSettings.sizeScale);
      updateSliderLabels();
      renderTuner();
    });
  });

  function bindSlider(element, prop, isFloat = false) {
    if (!element) return;
    element.addEventListener('input', (e) => {
      currentSettings[prop] = isFloat ? parseFloat(e.target.value) : parseInt(e.target.value, 10);
      if (prop === 'offsetX' || prop === 'offsetY') {
        currentSettings.corner = 'custom';
        cornerButtons.forEach(b => b.classList.remove('active'));
      }
      studioDirty = true;
      updateSliderLabels();
      renderTuner();
    });
  }

  bindSlider(sliderGain, 'gain', true);
  bindSlider(sliderScale, 'sizeScale', true);
  bindSlider(sliderOffsetX, 'offsetX', false);
  bindSlider(sliderOffsetY, 'offsetY', false);

  // Interactive click & drag directly on mainCanvas to position removal target anywhere
  if (mainCanvas) {
    let isDraggingTarget = false;
    const positionBoxFromPointer = (ev) => {
      if (!currentPreviewFrame || !currentBase) return;
      const rect = mainCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const normX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const normY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      const { width: w, height: h } = currentPreviewFrame;
      const wmSize = Math.max(8, Math.min(Math.round(currentBase.size * (currentSettings.sizeScale || 1)), Math.min(w, h)));
      const targetX = Math.max(0, Math.min(w - wmSize, Math.round(normX * w - wmSize / 2)));
      const targetY = Math.max(0, Math.min(h - wmSize, Math.round(normY * h - wmSize / 2)));

      currentSettings.corner = 'custom';
      currentSettings.offsetX = targetX - currentBase.x;
      currentSettings.offsetY = targetY - currentBase.y;
      studioDirty = true;
      cornerButtons.forEach(b => b.classList.remove('active'));
      syncOffsetSliderBounds(w, h);
      updateSliderLabels();
      renderTuner();
    };

    mainCanvas.addEventListener('pointerdown', (ev) => {
      isDraggingTarget = true;
      try { mainCanvas.setPointerCapture?.(ev.pointerId); } catch (e) {}
      positionBoxFromPointer(ev);
    });
    mainCanvas.addEventListener('pointermove', (ev) => {
      if (isDraggingTarget) positionBoxFromPointer(ev);
    });
    mainCanvas.addEventListener('pointerup', () => {
      isDraggingTarget = false;
    });
    mainCanvas.addEventListener('pointercancel', () => {
      isDraggingTarget = false;
    });
  }

  btnApplyPass?.addEventListener('click', async () => {
    if (!currentPreviewFrame || !watermarkEngine || !currentBase) return;
    const { width, height, imageData } = currentPreviewFrame;
    passHistory.push(new Uint8ClampedArray(imageData.data));
    passSettingsHistory.push({ ...currentSettings });
    applyRemovalToImageData(watermarkEngine, imageData, width, height, currentBase, currentSettings);
    if (currentOriginalBitmap && typeof currentOriginalBitmap.close === 'function') {
      try { currentOriginalBitmap.close(); } catch (e) {}
    }
    currentOriginalBitmap = await createImageBitmap(imageData);
    studioDirty = true;
    updatePassControls();
    renderTuner();
  });

  btnUndoPass?.addEventListener('click', async () => {
    if (!currentPreviewFrame || passHistory.length === 0) return;
    const prev = passHistory.pop();
    passSettingsHistory.pop();
    currentPreviewFrame.imageData.data.set(prev);
    if (currentOriginalBitmap && typeof currentOriginalBitmap.close === 'function') {
      try { currentOriginalBitmap.close(); } catch (e) {}
    }
    currentOriginalBitmap = await createImageBitmap(currentPreviewFrame.imageData);
    studioDirty = true;
    updatePassControls();
    renderTuner();
  });

  btnResetSliders?.addEventListener('click', async () => {
    if (currentPreviewFrame && originalFrameData) {
      currentPreviewFrame.imageData.data.set(originalFrameData);
      passHistory.length = 0;
      passSettingsHistory.length = 0;
      if (currentOriginalBitmap && typeof currentOriginalBitmap.close === 'function') {
        try { currentOriginalBitmap.close(); } catch (e) {}
      }
      currentOriginalBitmap = await createImageBitmap(currentPreviewFrame.imageData);
    }
    applyAutoSettings(true);
  });

  async function syncCurrentEditToBatch({ force = false } = {}) {
    if (!openedFromBatch || editingBatchItemId == null) return false;
    const item = batchController.items.find(
      it => it.id === editingBatchItemId && it.batchId === editingBatchGen
    );
    if (!item || !batchController.isBatchActive(item.batchId)) return false;
    if (!currentPreviewFrame || !watermarkEngine || !currentBase) return false;

    // Only apply back to the batch if the user made edits, or explicitly exported/forced
    if (!force && !studioDirty) {
      return false;
    }

    let canvas = null;
    try {
      const { width, height, imageData } = currentPreviewFrame;
      const copy = new ImageData(new Uint8ClampedArray(imageData.data), width, height);
      applyRemovalToImageData(watermarkEngine, copy, width, height, currentBase, currentSettings);

      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').putImageData(copy, 0, 0);

      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!blob || !batchController.isBatchActive(item.batchId)) return false;

      if (item.cleanedUrl) {
        try { URL.revokeObjectURL(item.cleanedUrl); } catch (e) {}
        batchController.activeObjectUrls.delete(item.cleanedUrl);
      }
      const cleanedUrl = URL.createObjectURL(blob);
      batchController.activeObjectUrls.add(cleanedUrl);

      item.cleanedBlob = blob;
      item.cleanedUrl = cleanedUrl;
      item.width = width;
      item.height = height;
      item.editedInStudio = true;
      item.studioState = {
        settings: { ...currentSettings },
        passOps: passSettingsHistory.map(op => ({ ...op }))
      };
      studioDirty = false;

      batchController.updateItemStatus(
        item,
        'completed',
        { detection: currentDetected || item.detection, editedInStudio: true },
        item.batchId
      );
      batchController.finishBatch(item.batchId);
      return true;
    } catch (err) {
      console.error('Failed to sync studio edits to batch:', err);
      return false;
    } finally {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas = null;
      }
    }
  }

  function clearCurrentSingleImage() {
    releaseSinglePreviewMemory();
    currentFile = null;
    openedFromBatch = false;
    editingBatchItemId = null;
    editingBatchGen = null;
    if (btnBackToBatch) btnBackToBatch.classList.add('hidden');
    if (tunerContainer) tunerContainer.classList.add('hidden');
    if (resultsArea) {
      resultsArea.classList.add('hidden');
      resultsArea.innerHTML = '';
    }
    clearBatchValidationAlert();
    fileInput.value = '';
  }

  btnClearImage?.addEventListener('click', clearCurrentSingleImage);

  async function returnToBatchView() {
    if (btnBackToBatch) btnBackToBatch.disabled = true;
    try {
      await syncCurrentEditToBatch();
    } finally {
      if (btnBackToBatch) btnBackToBatch.disabled = false;
    }

    releaseSinglePreviewMemory();
    currentFile = null;
    openedFromBatch = false;
    editingBatchItemId = null;
    editingBatchGen = null;
    if (btnBackToBatch) btnBackToBatch.classList.add('hidden');
    if (tunerContainer) tunerContainer.classList.add('hidden');
    if (resultsArea) {
      resultsArea.classList.add('hidden');
      resultsArea.innerHTML = '';
    }
    if (batchContainer && batchController.items.length > 0) {
      batchContainer.classList.remove('hidden');
      smoothScrollTo(batchContainer);
    }
  }

  btnBackToBatch?.addEventListener('click', returnToBatchView);

  // ── Scoped Studio Popup Error Dialog (auto-closes in max 6 seconds with live progress bar) ──
  const ERROR_DIALOG_MAX_MS = 6000;
  let errorDialogTimeoutId = null;
  let errorDialogRafId = null;

  function hideStudioErrorDialog() {
    if (errorDialogTimeoutId !== null) {
      clearTimeout(errorDialogTimeoutId);
      errorDialogTimeoutId = null;
    }
    if (errorDialogRafId !== null) {
      cancelAnimationFrame(errorDialogRafId);
      errorDialogRafId = null;
    }
    if (studioErrorDialog) {
      studioErrorDialog.classList.add('hidden');
    }
    if (studioErrorProgressBar) {
      studioErrorProgressBar.style.width = '100%';
    }
    if (batchAlert) {
      batchAlert.classList.add('hidden');
      if (batchAlertText) batchAlertText.textContent = '';
    }
  }

  function showStudioErrorDialog(message, title = 'Couldn\u2019t Process File') {
    hideStudioErrorDialog();
    if (studioErrorDialog && studioErrorMessage) {
      if (studioErrorTitle) studioErrorTitle.textContent = title;
      studioErrorMessage.textContent = message;
      if (studioErrorSeconds) studioErrorSeconds.textContent = '6s';
      if (studioErrorProgressBar) studioErrorProgressBar.style.width = '100%';
      studioErrorDialog.classList.remove('hidden');

      const studioShell = document.getElementById('studio-dock');
      if (studioShell) {
        const rect = studioShell.getBoundingClientRect();
        const vh = window.innerHeight || document.documentElement.clientHeight || 800;
        if (rect.top < 0 || rect.top > vh * 0.75) {
          smoothScrollTo(studioShell);
        }
      }

      const startTime = performance.now();
      const tickProgress = (now) => {
        if (!studioErrorDialog || studioErrorDialog.classList.contains('hidden')) return;
        const elapsed = now - startTime;
        const remainingMs = Math.max(0, ERROR_DIALOG_MAX_MS - elapsed);
        const pct = Math.max(0, Math.min(100, (remainingMs / ERROR_DIALOG_MAX_MS) * 100));
        if (studioErrorProgressBar) {
          studioErrorProgressBar.style.width = `${pct.toFixed(2)}%`;
        }
        if (studioErrorSeconds) {
          studioErrorSeconds.textContent = `${Math.max(0, Math.ceil(remainingMs / 1000))}s`;
        }
        if (remainingMs > 0) {
          errorDialogRafId = requestAnimationFrame(tickProgress);
        } else {
          hideStudioErrorDialog();
        }
      };

      errorDialogRafId = requestAnimationFrame(tickProgress);
      errorDialogTimeoutId = setTimeout(hideStudioErrorDialog, ERROR_DIALOG_MAX_MS);
    } else if (batchAlert && batchAlertText) {
      batchAlertText.textContent = message;
      batchAlert.classList.remove('hidden');
    }
  }

  studioErrorCloseBtn?.addEventListener('click', hideStudioErrorDialog);
  studioErrorDismissBtn?.addEventListener('click', hideStudioErrorDialog);
  studioErrorDialog?.addEventListener('click', (e) => {
    if (e.target === studioErrorDialog) hideStudioErrorDialog();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && studioErrorDialog && !studioErrorDialog.classList.contains('hidden')) {
      hideStudioErrorDialog();
    }
  });

  function showBatchValidationAlert(message, title = 'Notice') {
    showStudioErrorDialog(message, title);
  }

  function clearBatchValidationAlert() {
    hideStudioErrorDialog();
  }

  window.showStudioErrorDialog = showStudioErrorDialog;
  window.hideStudioErrorDialog = hideStudioErrorDialog;

  const batchController = {
    isProcessing: false,
    isCancelled: false,
    batchGeneration: 0,
    activeBatchId: null,
    items: [],
    activeObjectUrls: new Set(),

    isBatchActive(batchId) {
      return batchId != null && this.activeBatchId === batchId && !this.isCancelled;
    },

    initBatch(files) {
      // 1. Permanently invalidate previous batch and purge its memory/URLs
      this.purgeMemory();

      // 2. Assign unique generation ID to this new batch
      this.batchGeneration = (this.batchGeneration || 0) + 1;
      const batchId = this.batchGeneration;
      this.activeBatchId = batchId;
      this.isCancelled = false;
      this.isProcessing = false;
      clearBatchValidationAlert();

      tunerContainer.classList.add('hidden');
      resultsArea.classList.add('hidden');
      if (batchContainer) batchContainer.classList.remove('hidden');

      if (batchProgressTitle) batchProgressTitle.textContent = 'Preparing Batch...';
      if (batchProgressCount) batchProgressCount.textContent = `0 of ${files.length} completed`;
      if (batchProgressBar) batchProgressBar.style.width = '0%';
      if (btnBatchDownloadZip) {
        btnBatchDownloadZip.disabled = true;
        btnBatchDownloadZip.onclick = null;
        btnBatchDownloadZip.innerHTML = `${SVG_ICONS.download} <span>Download All Cleaned Images (.ZIP)</span>`;
      }
      if (batchItemsList) batchItemsList.innerHTML = '';

      const usedNames = new Set();
      const batchUrls = new Set();
      this.activeObjectUrls = batchUrls;

      this.items = files.map((file, idx) => {
        const outputFilename = generateUniqueZipName(file.name, usedNames);
        const originalUrl = URL.createObjectURL(file);
        batchUrls.add(originalUrl);

        const item = {
          batchId,
          id: `batch-${batchId}-item-${idx + 1}`,
          file,
          originalName: file.name,
          originalUrl,
          status: 'queued',
          cleanedBlob: null,
          cleanedUrl: null,
          detection: null,
          errorMessage: null,
          outputFilename,
          width: 0,
          height: 0
        };

        this.renderItemCard(item);
        return item;
      });

      smoothScrollTo(batchContainer);

      // Start sequential asynchronous loop for this specific batch
      this.startProcessing(batchId);
    },

    renderItemCard(item) {
      if (!batchItemsList) return;
      const card = document.createElement('div');
      card.className = `batch-item-card is-${item.status}`;
      card.id = `card-${item.id}`;

      // Item Header
      const header = document.createElement('div');
      header.className = 'batch-item-header';

      const nameEl = document.createElement('div');
      nameEl.className = 'batch-item-name';
      nameEl.title = item.originalName;
      nameEl.innerHTML = SVG_ICONS.image;
      const nameSpan = document.createElement('span');
      nameSpan.textContent = item.originalName;
      nameEl.appendChild(nameSpan);

      const headerRight = document.createElement('div');
      headerRight.className = 'flex items-center gap-2';

      const pill = document.createElement('span');
      pill.className = `batch-status-pill status-${item.status}`;
      pill.id = `pill-${item.id}`;
      pill.innerHTML = `${SVG_ICONS.clock} <span>Queued</span>`;

      const btnRemoveCard = document.createElement('button');
      btnRemoveCard.type = 'button';
      btnRemoveCard.className = 'btn btn-danger-ghost text-xs btn-batch-remove';
      btnRemoveCard.style.padding = '0.28rem 0.65rem';
      btnRemoveCard.title = 'Remove this image from batch';
      btnRemoveCard.innerHTML = `${SVG_ICONS.trash} <span>Remove</span>`;
      btnRemoveCard.onclick = () => {
        if (this.isProcessing) {
          showBatchValidationAlert('Please wait for the current item to finish or click Clear Batch.');
          return;
        }
        this.removeItem(item.id);
      };

      headerRight.appendChild(pill);
      headerRight.appendChild(btnRemoveCard);

      header.appendChild(nameEl);
      header.appendChild(headerRight);

      // Previews Grid
      const previews = document.createElement('div');
      previews.className = 'batch-card-previews';

      // Original Thumbnail
      const origBox = document.createElement('div');
      origBox.className = 'batch-thumb-box';
      const origLabel = document.createElement('div');
      origLabel.className = 'batch-thumb-label';
      origLabel.innerHTML = `${SVG_ICONS.image} <span>Original</span>`;
      const origWrapper = document.createElement('div');
      origWrapper.className = 'batch-thumb-wrapper checker';
      const origImg = document.createElement('img');
      origImg.src = item.originalUrl;
      origImg.alt = 'Original preview';
      origImg.className = 'batch-thumb-img';
      origWrapper.appendChild(origImg);
      origBox.appendChild(origLabel);
      origBox.appendChild(origWrapper);

      // Cleaned Thumbnail Placeholder
      const cleanBox = document.createElement('div');
      cleanBox.className = 'batch-thumb-box';
      const cleanLabel = document.createElement('div');
      cleanLabel.className = 'batch-thumb-label is-cleaned';
      cleanLabel.innerHTML = `${SVG_ICONS.sparkle} <span>Cleaned</span>`;
      const cleanWrapper = document.createElement('div');
      cleanWrapper.className = 'batch-thumb-wrapper checker';
      cleanWrapper.id = `clean-wrapper-${item.id}`;
      cleanWrapper.innerHTML = `
        <div class="batch-thumb-placeholder">
          ${SVG_ICONS.clock}
          <span>Waiting in queue...</span>
        </div>
      `;
      cleanBox.appendChild(cleanLabel);
      cleanBox.appendChild(cleanWrapper);

      previews.appendChild(origBox);
      previews.appendChild(cleanBox);

      // Footer
      const footer = document.createElement('div');
      footer.className = 'batch-item-footer';
      footer.id = `footer-${item.id}`;

      const meta = document.createElement('div');
      meta.className = 'batch-item-meta';
      meta.id = `meta-${item.id}`;
      const kb = (item.file.size / 1024).toFixed(1);
      meta.innerHTML = `<span>Size: <strong>${kb} KB</strong></span>`;

      const actions = document.createElement('div');
      actions.className = 'batch-item-actions flex gap-2 items-center';
      actions.id = `actions-${item.id}`;

      footer.appendChild(meta);
      footer.appendChild(actions);

      card.appendChild(header);
      card.appendChild(previews);
      card.appendChild(footer);

      batchItemsList.appendChild(card);
    },

    updateItemStatus(item, status, details = {}, batchId = null) {
      if (batchId != null && !this.isBatchActive(batchId)) return;
      item.status = status;
      const card = document.getElementById(`card-${item.id}`);
      if (card) {
        card.className = `batch-item-card is-${status}`;
      }

      const pill = document.getElementById(`pill-${item.id}`);
      if (pill) {
        pill.className = `batch-status-pill status-${status}`;
        if (status === 'queued') {
          pill.innerHTML = `${SVG_ICONS.clock} <span>Queued</span>`;
        } else if (status === 'processing') {
          pill.innerHTML = '<span class="status-spinner"></span> <span>Processing...</span>';
        } else if (status === 'completed') {
          pill.innerHTML = `${SVG_ICONS.check} <span>Cleaned</span>`;
        } else if (status === 'needs-review') {
          pill.innerHTML = `${SVG_ICONS.warn} <span>Needs Review</span>`;
        } else if (status === 'failed') {
          pill.innerHTML = `${SVG_ICONS.close} <span>Failed</span>`;
        }
      }

      const cleanWrapper = document.getElementById(`clean-wrapper-${item.id}`);
      if (cleanWrapper) {
        if (status === 'processing') {
          cleanWrapper.innerHTML = `
            <div class="batch-thumb-placeholder is-scanning">
              <div class="status-spinner" style="width: 1.25rem; height: 1.25rem;"></div>
              <span>Scanning &amp; unblending...</span>
            </div>
          `;
        } else if (status === 'completed' && item.cleanedUrl) {
          cleanWrapper.innerHTML = `<img src="${item.cleanedUrl}" alt="Cleaned preview" class="batch-thumb-img" />`;
        } else if (status === 'needs-review') {
          cleanWrapper.innerHTML = `
            <div class="batch-thumb-placeholder" style="color: #fde68a; border-color: rgba(245, 158, 11, 0.45); background: rgba(245, 158, 11, 0.1);">
              ${SVG_ICONS.warn}
              <span>Skipped (Review)</span>
            </div>
          `;
        } else if (status === 'failed') {
          cleanWrapper.innerHTML = `
            <div class="batch-thumb-placeholder" style="color: #fda4af; border-color: rgba(244, 63, 94, 0.5); background: rgba(244, 63, 94, 0.1);">
              ${SVG_ICONS.close}
              <span>Failed</span>
            </div>
          `;
        }
      }

      const meta = document.getElementById(`meta-${item.id}`);
      const footer = document.getElementById(`footer-${item.id}`);
      const actions = document.getElementById(`actions-${item.id}`);

      if (meta) {
        const kb = (item.file.size / 1024).toFixed(1);
        let metaHtml = `<span>Size: <strong>${kb} KB</strong></span>`;
        if (item.width && item.height) {
          metaHtml = `<span>${item.width}&times;${item.height}px &bull; Size: <strong>${kb} KB</strong></span>`;
        }
        if (status === 'completed' && item.editedInStudio) {
          metaHtml += ` &bull; <span><strong>Edited in Studio</strong></span>`;
        } else if (status === 'completed' && item.detection) {
          const scorePct = Math.round(item.detection.score * 100);
          metaHtml += ` &bull; <span>Detected: <strong>${this.escapeText(item.detection.name)}</strong> (${scorePct}% match)</span>`;
        }
        meta.innerHTML = metaHtml;
      }

      // Clear previous alerts on card
      if (card) {
        const existingAlert = card.querySelector('.batch-item-alert');
        if (existingAlert) existingAlert.remove();
      }

      if (actions) {
        actions.innerHTML = '';

        if (status === 'completed' && item.cleanedBlob) {
          const btnDl = document.createElement('button');
          btnDl.type = 'button';
          btnDl.className = 'btn btn-secondary text-xs';
          btnDl.innerHTML = `${SVG_ICONS.download} <span>Download PNG</span>`;
          btnDl.onclick = () => {
            const a = document.createElement('a');
            a.href = item.cleanedUrl;
            a.download = item.outputFilename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
          };
          actions.appendChild(btnDl);

          const btnTune = document.createElement('button');
          btnTune.type = 'button';
          btnTune.className = 'btn btn-secondary text-xs btn-open-tuner';
          btnTune.innerHTML = `${SVG_ICONS.sliders} <span>Edit in Studio</span>`;
          btnTune.onclick = () => {
            if (this.isProcessing) return;
            this.openInTuner(item);
          };
          actions.appendChild(btnTune);
        } else if (status === 'needs-review') {
          const alertBox = document.createElement('div');
          alertBox.className = 'batch-item-alert alert-warning mt-2 w-full';
          const msg = details.message || 'Watermark detection confidence was low. Image was not cleaned to prevent distortion.';
          alertBox.innerHTML = `${SVG_ICONS.warn} <span>${this.escapeText(msg)}</span>`;
          if (footer) footer.parentNode.insertBefore(alertBox, footer);

          const btnForce = document.createElement('button');
          btnForce.type = 'button';
          btnForce.className = 'btn btn-secondary text-xs btn-batch-force-clean';
          btnForce.innerHTML = `${SVG_ICONS.sparkle} <span>Force Clean</span>`;
          btnForce.onclick = () => {
            if (this.isProcessing) return;
            this.forceCleanItem(item.id);
          };
          actions.appendChild(btnForce);

          const btnTuner = document.createElement('button');
          btnTuner.type = 'button';
          btnTuner.className = 'btn btn-secondary text-xs btn-open-tuner';
          btnTuner.innerHTML = `${SVG_ICONS.sliders} <span>Open in Studio</span>`;
          btnTuner.onclick = () => {
            if (this.isProcessing) {
              showBatchValidationAlert('Please wait until the current batch finishes cleaning before opening an image.', 'Studio Busy');
              return;
            }
            this.openInTuner(item);
          };
          actions.appendChild(btnTuner);
        } else if (status === 'failed') {
          const alertBox = document.createElement('div');
          alertBox.className = 'batch-item-alert alert-error mt-2 w-full';
          const errMsg = details.error || item.errorMessage || 'Failed to process image.';
          alertBox.innerHTML = `${SVG_ICONS.warn} <span>${this.escapeText(errMsg)}</span>`;
          if (footer) footer.parentNode.insertBefore(alertBox, footer);
        }
      }
    },

    updateProgress(currentProcessed, total, completedCount, batchId = null) {
      if (batchId != null && !this.isBatchActive(batchId)) return;
      const pct = total > 0 ? Math.round((currentProcessed / total) * 100) : 0;
      if (batchProgressBar) {
        batchProgressBar.style.width = `${pct}%`;
      }
      if (currentProcessed < total) {
        if (batchProgressTitle) {
          batchProgressTitle.textContent = `Cleaning image ${currentProcessed + 1} of ${total}...`;
        }
        if (batchProgressCount) {
          batchProgressCount.textContent = `${completedCount} of ${total} images completed`;
        }
      } else {
        if (batchProgressTitle) {
          batchProgressTitle.textContent = 'Batch Processing Completed';
        }
        const reviewCount = this.items.filter(it => it.status === 'needs-review').length;
        const failedCount = this.items.filter(it => it.status === 'failed').length;
        let countText = `${completedCount} of ${total} images cleaned successfully`;
        if (reviewCount > 0 || failedCount > 0) {
          const notes = [];
          if (reviewCount > 0) notes.push(`${reviewCount} need review`);
          if (failedCount > 0) notes.push(`${failedCount} failed`);
          countText += ` (${notes.join(', ')})`;
        }
        if (batchProgressCount) {
          batchProgressCount.textContent = countText;
        }
      }
    },

    cancelBatch() {
      this.activeBatchId = null;
      this.isCancelled = true;
      this.isProcessing = false;
      this.purgeMemory();
      if (batchContainer) batchContainer.classList.add('hidden');
      clearBatchValidationAlert();
      fileInput.value = '';
    },

    async startProcessing(batchId = this.activeBatchId) {
      if (!batchId || !this.isBatchActive(batchId) || this.isProcessing) return;
      this.isProcessing = true;
      if (btnBatchDownloadZip) btnBatchDownloadZip.disabled = true;

      // 1. Ensure engine initialized
      try {
        if (!watermarkEngine) {
          watermarkEngine = await WatermarkEngine.create();
        }
      } catch (err) {
        if (!this.isBatchActive(batchId)) return;
        console.error('Failed to initialize WatermarkEngine:', err);
        this.items.forEach(item => {
          this.updateItemStatus(item, 'failed', { error: 'Failed to load watermark templates: ' + err.message }, batchId);
        });
        this.finishBatch(batchId);
        return;
      }

      if (!this.isBatchActive(batchId)) return;

      const batchItems = [...this.items];
      const total = batchItems.length;
      let completedCount = 0;

      // 2. Sequential loop (one image at a time)
      for (let i = 0; i < total; i++) {
        if (!this.isBatchActive(batchId)) return;
        const item = batchItems[i];
        if (item.status !== 'queued') continue;

        this.updateItemStatus(item, 'processing', {}, batchId);
        this.updateProgress(i, total, completedCount, batchId);

        // Allow UI thread to breathe and render spinner
        await new Promise(r => setTimeout(r, 40));
        if (!this.isBatchActive(batchId)) return;

        let frame = null;
        let copy = null;
        let canvas = null;

        try {
          // Decode image
          frame = await (this.grabImageFrame || grabImageFrame)(item.file);
          if (!this.isBatchActive(batchId)) return;
          const { width, height, imageData } = frame;
          item.width = width;
          item.height = height;

          // Independent async auto-detection for this image (yielding to keep UI responsive)
          const detected = await detectWatermarkCandidateAsync(
            imageData,
            width,
            height,
            watermarkEngine,
            { shouldAbort: () => !this.isBatchActive(batchId) }
          );
          if (!this.isBatchActive(batchId) || !detected) return;
          item.detection = detected;

          // Watermark Detection Confidence Policy:
          // An image must NEVER be silently cleaned with fallback presets if detection is uncertain.
          // matchFound must be true and score must be >= 0.10.
          if (!detected || !detected.matchFound || detected.score < 0.10) {
            const scorePct = detected && Number.isFinite(detected.score) ? Math.round(detected.score * 100) : 0;
            this.updateItemStatus(item, 'needs-review', {
              detection: detected,
              message: `Watermark not detected with high confidence (${scorePct}% match). Skipped automatic cleaning to avoid distortion.`
            }, batchId);
          } else {
            // High confidence match -> Run cleaning engine on a clone of imageData
            const base = watermarkEngine.getWatermarkInfo(width, height);
            copy = new ImageData(new Uint8ClampedArray(imageData.data), width, height);

            cleanFrame(watermarkEngine, copy, width, height, base, detected);

            // Export cleaned frame to PNG Blob
            canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.putImageData(copy, 0, 0);

            const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));

            // Explicit cleanup of canvas buffer
            canvas.width = 0;
            canvas.height = 0;
            canvas = null;

            if (!this.isBatchActive(batchId)) return;

            if (!blob) {
              throw new Error('Canvas PNG Blob creation failed.');
            }

            const cleanedUrl = URL.createObjectURL(blob);
            this.activeObjectUrls.add(cleanedUrl);

            item.cleanedBlob = blob;
            item.cleanedUrl = cleanedUrl;

            this.updateItemStatus(item, 'completed', { detection: detected }, batchId);
            completedCount++;
          }
        } catch (err) {
          if (!this.isBatchActive(batchId)) return;
          console.error(`Error processing batch item ${item.originalName}:`, err);
          item.errorMessage = err.message || 'Processing error';
          this.updateItemStatus(item, 'failed', { error: item.errorMessage }, batchId);
        } finally {
          // Release temporary canvas and ImageData references on success, failure, and cancellation
          if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
            canvas = null;
          }
          if (frame) {
            frame.imageData = null;
            frame = null;
          }
          copy = null;
        }

        if (!this.isBatchActive(batchId)) return;
        this.updateProgress(i + 1, total, completedCount, batchId);
      }

      if (this.isBatchActive(batchId)) {
        this.finishBatch(batchId);
      }
    },

    openInTuner(item) {
      if (this.isProcessing) return;
      if (!item || !item.file) return;

      // Hide batch view and allow returning to batch with synced edits
      if (batchContainer) batchContainer.classList.add('hidden');
      handleImageFile(item.file, { fromBatch: true, batchItem: item });
    },

    removeItem(itemId) {
      const idx = this.items.findIndex(it => it.id === itemId);
      if (idx === -1) return;
      const [removed] = this.items.splice(idx, 1);
      if (removed.originalUrl) {
        try { URL.revokeObjectURL(removed.originalUrl); } catch (e) {}
        this.activeObjectUrls.delete(removed.originalUrl);
      }
      if (removed.cleanedUrl) {
        try { URL.revokeObjectURL(removed.cleanedUrl); } catch (e) {}
        this.activeObjectUrls.delete(removed.cleanedUrl);
      }
      removed.cleanedBlob = null;
      const card = document.getElementById(`card-${itemId}`);
      if (card) card.remove();

      if (this.items.length === 0) {
        this.purgeMemory();
        if (batchContainer) batchContainer.classList.add('hidden');
        return;
      }
      this.finishBatch(this.activeBatchId);
    },

    async forceCleanItem(itemId) {
      const item = this.items.find(it => it.id === itemId);
      if (!item || this.isProcessing) return;
      const batchId = item.batchId;
      let frame = null;
      let copy = null;
      let canvas = null;

      this.updateItemStatus(item, 'processing', {}, batchId);
      try {
        if (!watermarkEngine) {
          watermarkEngine = await WatermarkEngine.create();
        }
        frame = await (this.grabImageFrame || grabImageFrame)(item.file);
        if (!this.isBatchActive(batchId)) return;
        const { width, height, imageData } = frame;
        item.width = width;
        item.height = height;

        const base = watermarkEngine.getWatermarkInfo(width, height);
        const preset = item.detection || getAdaptiveImagePreset('new', width, height);
        copy = new ImageData(new Uint8ClampedArray(imageData.data), width, height);
        applyRemovalToImageData(watermarkEngine, copy, width, height, base, { ...preset, mode: 'alpha' });

        canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').putImageData(copy, 0, 0);

        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('Canvas PNG Blob creation failed.');

        if (item.cleanedUrl) {
          try { URL.revokeObjectURL(item.cleanedUrl); } catch (e) {}
          this.activeObjectUrls.delete(item.cleanedUrl);
        }
        const cleanedUrl = URL.createObjectURL(blob);
        this.activeObjectUrls.add(cleanedUrl);
        item.cleanedBlob = blob;
        item.cleanedUrl = cleanedUrl;

        this.updateItemStatus(item, 'completed', { detection: item.detection }, batchId);
        this.finishBatch(batchId);
      } catch (err) {
        if (!this.isBatchActive(batchId)) return;
        item.errorMessage = err.message || 'Force clean failed';
        this.updateItemStatus(item, 'failed', { error: item.errorMessage }, batchId);
        this.finishBatch(batchId);
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
          canvas = null;
        }
        if (frame) {
          frame.imageData = null;
          frame = null;
        }
        copy = null;
      }
    },

    finishBatch(batchId = null) {
      if (batchId != null && !this.isBatchActive(batchId)) return;
      if (!this.activeBatchId) return;

      this.isProcessing = false;
      if (btnBatchReset) btnBatchReset.disabled = false;

      const completedItems = this.items.filter(it => it.status === 'completed' && it.cleanedBlob);
      const total = this.items.length;
      this.updateProgress(total, total, completedItems.length, batchId);

      if (btnBatchDownloadZip) {
        if (completedItems.length > 0) {
          btnBatchDownloadZip.disabled = false;
          btnBatchDownloadZip.innerHTML = `
            ${SVG_ICONS.download}
            <span>Download All Cleaned Images (${completedItems.length} .PNG in .ZIP)</span>
          `;

          btnBatchDownloadZip.onclick = async () => {
            if (this.isProcessing) return;
            const itemsToZip = this.items.filter(it => it.status === 'completed' && it.cleanedBlob);
            if (itemsToZip.length === 0) {
              showBatchValidationAlert('No completed images available to package into ZIP.');
              return;
            }

            const zipBatchId = this.activeBatchId;
            if (!this.isBatchActive(zipBatchId)) return;

            const originalHtml = btnBatchDownloadZip.innerHTML;
            btnBatchDownloadZip.disabled = true;
            btnBatchDownloadZip.innerHTML = '<span class="status-spinner"></span> <span>Creating ZIP...</span>';
            showStudioLoader('Packaging Your Photos...', `Saving ${itemsToZip.length} cleaned photos into one ZIP file.`, 'render');

            let zipUrl = null;
            try {
              const fileEntries = itemsToZip.map(it => ({
                name: it.outputFilename,
                blob: it.cleanedBlob
              }));

              const zipBlob = await createZipArchiveBlob(fileEntries);
              if (!this.isBatchActive(zipBatchId)) {
                return;
              }

              zipUrl = URL.createObjectURL(zipBlob);
              if (!this.isBatchActive(zipBatchId)) {
                URL.revokeObjectURL(zipUrl);
                zipUrl = null;
                return;
              }

              const a = document.createElement('a');
              a.href = zipUrl;
              a.download = 'clearmark_cleaned_images.zip';
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);

              const currentZipUrl = zipUrl;
              zipUrl = null;
              setTimeout(() => {
                try { URL.revokeObjectURL(currentZipUrl); } catch (e) {}
              }, 30000);
            } catch (err) {
              if (zipUrl) {
                try { URL.revokeObjectURL(zipUrl); } catch (e) {}
                zipUrl = null;
              }
              if (!this.isBatchActive(zipBatchId)) return;
              console.error('ZIP generation failed:', err);
              showBatchValidationAlert('ZIP generation error: ' + (err.message || err));
            } finally {
              hideStudioLoader();
              if (zipUrl) {
                try { URL.revokeObjectURL(zipUrl); } catch (e) {}
                zipUrl = null;
              }
              if (this.isBatchActive(zipBatchId)) {
                btnBatchDownloadZip.innerHTML = originalHtml;
                const hasCompleted = this.items.some(it => it.status === 'completed' && it.cleanedBlob);
                btnBatchDownloadZip.disabled = !hasCompleted;
              }
            }
          };
        } else {
          btnBatchDownloadZip.disabled = true;
          btnBatchDownloadZip.onclick = null;
          btnBatchDownloadZip.innerHTML = `
            ${SVG_ICONS.download}
            <span>No Cleaned Images to Download</span>
          `;
        }
      }
    },

    purgeMemory() {
      this.activeBatchId = null;
      if (this.activeObjectUrls) {
        this.activeObjectUrls.forEach(url => {
          try { URL.revokeObjectURL(url); } catch (e) { }
        });
        this.activeObjectUrls.clear();
      }
      this.items = [];
      if (batchItemsList) batchItemsList.innerHTML = '';
      if (batchProgressBar) batchProgressBar.style.width = '0%';
      if (batchProgressCount) batchProgressCount.textContent = '0 of 0 completed';
      if (batchProgressTitle) batchProgressTitle.textContent = 'Processing Batch';
      if (btnBatchDownloadZip) {
        btnBatchDownloadZip.disabled = true;
        btnBatchDownloadZip.onclick = null;
        btnBatchDownloadZip.innerHTML = `
          ${SVG_ICONS.download}
          <span>Download All Cleaned Images (.ZIP)</span>
        `;
      }
    },

    escapeText(text) {
      if (typeof text !== 'string') return '';
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }
  };

  // Expose controller and helpers for testability
  batchController.grabImageFrame = grabImageFrame;
  window.batchController = batchController;
  window.grabImageFrame = grabImageFrame;
  window.handleImageFile = handleImageFile;
  window.isAcceptedImageFormat = isAcceptedImageFormat;
  window.detectWatermarkCandidate = detectWatermarkCandidate;
  window.detectWatermarkCandidateAsync = detectWatermarkCandidateAsync;
  window.cleanFrame = cleanFrame;
  window.removeWatermark = removeWatermark;
  window.getWatermarkInfo = getWatermarkInfo;

  const ACCEPTED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

  function isAcceptedImageFormat(file) {
    if (!file || typeof file.type !== 'string') return false;
    return ACCEPTED_IMAGE_MIME_TYPES.has(file.type.toLowerCase().trim());
  }

  function handleImageSelection(filesList) {
    if (isProcessing || batchController.isProcessing) return;
    clearBatchValidationAlert();

    const rawFiles = Array.from(filesList || []);
    if (rawFiles.length === 0) return;

    if (rawFiles.length > 5) {
      showBatchValidationAlert(`Maximum 5 images allowed per batch. You selected ${rawFiles.length} files. Please select between 1 and 5 images.`);
      return;
    }

    const invalidFiles = rawFiles.filter(f => !isAcceptedImageFormat(f) || f.size === 0);
    if (invalidFiles.length > 0) {
      const names = invalidFiles.map(f => f.name || 'unnamed').join(', ');
      showBatchValidationAlert(`Selected files include unsupported or empty files (${names}). Only valid images (PNG, JPG, WebP) are supported.`);
      return;
    }

    if (rawFiles.length === 1) {
      if (batchContainer) batchContainer.classList.add('hidden');
      batchController.purgeMemory();
      handleImageFile(rawFiles[0]);
      return;
    }

    // 2 to 5 images: Initialize Batch mode
    releaseSinglePreviewMemory();
    currentFile = null;
    batchController.initBatch(rawFiles);
  }

  btnBatchReset?.addEventListener('click', () => {
    if (batchController.isProcessing) {
      batchController.cancelBatch();
    } else {
      batchController.purgeMemory();
      if (batchContainer) batchContainer.classList.add('hidden');
      clearBatchValidationAlert();
      fileInput.value = '';
    }
  });

  dropzone.onclick = () => {
    if (!isProcessing && !batchController.isProcessing) fileInput.click();
  };

  dropzone.ondragover = (e) => {
    e.preventDefault();
    if (!isProcessing && !batchController.isProcessing) dropzone.classList.add('drag-over');
  };

  dropzone.ondragleave = () => dropzone.classList.remove('drag-over');

  dropzone.ondrop = (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    if (isProcessing || batchController.isProcessing) return;
    if (e.dataTransfer && e.dataTransfer.files) {
      handleImageSelection(e.dataTransfer.files);
    }
  };

  fileInput.onchange = (e) => {
    if (isProcessing || batchController.isProcessing) return;
    if (e.target && e.target.files) {
      handleImageSelection(e.target.files);
    }
    fileInput.value = '';
  };

  async function grabImageFrame(file) {
    if (typeof createImageBitmap === 'function') {
      let bmp = null;
      let c = null;
      try {
        bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        const width = bmp.width;
        const height = bmp.height;
        c = document.createElement('canvas');
        c.width = width;
        c.height = height;
        const cx = c.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bmp, 0, 0, width, height);
        const imageData = cx.getImageData(0, 0, width, height);
        return { width, height, imageData };
      } catch {
        // Fallback to Image element
      } finally {
        if (bmp && typeof bmp.close === 'function') {
          try { bmp.close(); } catch (e) {}
        }
        if (c) {
          c.width = 0;
          c.height = 0;
          c = null;
        }
      }
    }

    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const cx = c.getContext('2d', { willReadFrequently: true });
        cx.drawImage(img, 0, 0, w, h);
        const imageData = cx.getImageData(0, 0, w, h);
        c.width = 0;
        c.height = 0;
        URL.revokeObjectURL(url);
        resolve({ width: w, height: h, imageData });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not read image file.'));
      };
      img.src = url;
    });
  }

  function copyImageDataRegion(imageData, roi) {
    const out = new Uint8ClampedArray(roi.width * roi.height * 4);
    const src = imageData.data;
    const srcStride = imageData.width * 4;
    const dstStride = roi.width * 4;
    const srcOffsetX = roi.x * 4;
    for (let row = 0; row < roi.height; row++) {
      const srcStart = (roi.y + row) * srcStride + srcOffsetX;
      out.set(src.subarray(srcStart, srcStart + dstStride), row * dstStride);
    }
    return new ImageData(out, roi.width, roi.height);
  }

  function renderTuner() {
    if (!currentPreviewFrame || !mainCanvas || !watermarkEngine) return;
    const { width, height, imageData } = currentPreviewFrame;

    const wm = resolveBox(currentBase, width, height, currentSettings);
    const roi = getRoi(width, height, wm);

    // Clean only the ROI pixels instead of cloning the full-resolution image on every slider tick
    const roiCopy = copyImageDataRegion(imageData, roi);
    applyRemovalToImageData(
      watermarkEngine,
      roiCopy,
      roi.width,
      roi.height,
      { ...currentBase, x: currentBase.x - roi.x, y: currentBase.y - roi.y },
      currentSettings
    );

    if (!tunerRoiCanvas) {
      tunerRoiCanvas = document.createElement('canvas');
    }
    tunerRoiCanvas.width = roi.width;
    tunerRoiCanvas.height = roi.height;
    tunerRoiCanvas.getContext('2d').putImageData(roiCopy, 0, 0);

    const maxW = 360;
    const scale = Math.min(1, maxW / width);
    mainCanvas.width = Math.round(width * scale);
    mainCanvas.height = Math.round(height * scale);
    const mctx = mainCanvas.getContext('2d');
    if (currentOriginalBitmap) {
      mctx.drawImage(currentOriginalBitmap, 0, 0, mainCanvas.width, mainCanvas.height);
    } else {
      mctx.clearRect(0, 0, mainCanvas.width, mainCanvas.height);
    }
    mctx.drawImage(
      tunerRoiCanvas,
      0, 0, roi.width, roi.height,
      roi.x * scale, roi.y * scale, roi.width * scale, roi.height * scale
    );
    mctx.strokeStyle = '#38bdf8';
    mctx.lineWidth = 2;
    mctx.strokeRect(wm.x * scale, wm.y * scale, wm.width * scale, wm.height * scale);

    if (zoomCanvas && currentOriginalBitmap) {
      const zctx = zoomCanvas.getContext('2d');
      zctx.imageSmoothingEnabled = false;
      zctx.clearRect(0, 0, zoomCanvas.width, zoomCanvas.height);
      zctx.drawImage(currentOriginalBitmap, roi.x, roi.y, roi.width, roi.height, 0, 0, zoomCanvas.width, zoomCanvas.height);
      const sx = zoomCanvas.width / roi.width;
      const sy = zoomCanvas.height / roi.height;
      zctx.strokeStyle = '#38bdf8';
      zctx.lineWidth = 2;
      zctx.strokeRect((wm.x - roi.x) * sx, (wm.y - roi.y) * sy, wm.width * sx, wm.height * sy);
    }

    if (zoomCleanedCanvas) {
      const zctx = zoomCleanedCanvas.getContext('2d');
      zctx.imageSmoothingEnabled = false;
      zctx.clearRect(0, 0, zoomCleanedCanvas.width, zoomCleanedCanvas.height);

      zctx.drawImage(tunerRoiCanvas, 0, 0, roi.width, roi.height, 0, 0, zoomCleanedCanvas.width, zoomCleanedCanvas.height);

      const sx = zoomCleanedCanvas.width / roi.width;
      const sy = zoomCleanedCanvas.height / roi.height;
      zctx.strokeStyle = '#10b981';
      zctx.lineWidth = 2;
      zctx.strokeRect((wm.x - roi.x) * sx, (wm.y - roi.y) * sy, wm.width * sx, wm.height * sy);
    }
  }

  async function handleImageFile(file, opts = {}) {
    if (!file || isProcessing) return;
    if (file.type && !file.type.startsWith('image/')) {
      showBatchValidationAlert('Unsupported file format. Please select a valid PNG, JPG, or WebP image.');
      return;
    }

    clearBatchValidationAlert();
    releaseSinglePreviewMemory();
    openedFromBatch = Boolean(opts && opts.fromBatch);
    const batchItem = opts && opts.batchItem ? opts.batchItem : null;
    editingBatchItemId = openedFromBatch && batchItem ? batchItem.id : null;
    editingBatchGen = openedFromBatch && batchItem ? batchItem.batchId : null;
    if (btnBackToBatch) {
      btnBackToBatch.classList.toggle('hidden', !openedFromBatch);
    }

    setDropzoneLoading(true, 'Opening Photo...');
    showStudioLoader('Opening Your Photo...', 'Preparing your image right on your device.', 'decode');
    currentFile = file;

    resultsArea.classList.add('hidden');
    tunerContainer.classList.add('hidden');

    try {
      if (!watermarkEngine) {
        watermarkEngine = await WatermarkEngine.create();
      }

      currentPreviewFrame = await grabImageFrame(file);
      originalFrameData = new Uint8ClampedArray(currentPreviewFrame.imageData.data);
      currentBase = watermarkEngine.getWatermarkInfo(currentPreviewFrame.width, currentPreviewFrame.height);

      showStudioLoader('Finding the Watermark...', 'Checking common corners for sparkle icons.', 'detect');
      await new Promise(r => setTimeout(r, 20));

      currentDetected = await detectWatermarkCandidateAsync(
        currentPreviewFrame.imageData,
        currentPreviewFrame.width,
        currentPreviewFrame.height,
        watermarkEngine
      );

      // Replay any prior Studio passes & settings when re-opening an edited batch item
      const savedStudio = batchItem && batchItem.studioState ? batchItem.studioState : null;
      if (savedStudio && Array.isArray(savedStudio.passOps)) {
        for (const op of savedStudio.passOps) {
          passHistory.push(new Uint8ClampedArray(currentPreviewFrame.imageData.data));
          passSettingsHistory.push({ ...op });
          applyRemovalToImageData(
            watermarkEngine,
            currentPreviewFrame.imageData,
            currentPreviewFrame.width,
            currentPreviewFrame.height,
            currentBase,
            op
          );
        }
      }
      currentOriginalBitmap = await createImageBitmap(currentPreviewFrame.imageData);

      showStudioLoader('Preparing Preview...', 'Setting up your close-up preview and cleanup options.', 'render');
      await new Promise(r => setTimeout(r, 20));

      tunerContainer.classList.remove('hidden');
      if (savedStudio && savedStudio.settings) {
        Object.assign(currentSettings, savedStudio.settings);
        studioDirty = false;
        syncControlsToSettings();
      } else {
        applyAutoSettings(false);
        studioDirty = false;
      }
      smoothScrollTo(tunerContainer);
    } catch (err) {
      console.error('Image processing failed:', err);
      releaseSinglePreviewMemory();
      currentFile = null;
      openedFromBatch = false;
      editingBatchItemId = null;
      editingBatchGen = null;
      if (btnBackToBatch) btnBackToBatch.classList.add('hidden');
      showBatchValidationAlert('Failed to process image: ' + (err && err.message ? err.message : 'Could not decode or analyze this image file.'));
    } finally {
      hideStudioLoader();
      setDropzoneLoading(false);
    }
  }

  btnExport?.addEventListener('click', async () => {
    if (!currentFile || !watermarkEngine || !currentPreviewFrame || isExporting) return;
    isExporting = true;

    tunerContainer.classList.add('hidden');
    resultsArea.classList.add('hidden');
    showStudioLoader('Cleaning Your Photo...', 'Applying your final cleanup and preparing the download.', 'render');

    let canvas = null;
    try {
      revokeSingleObjectUrls();

      const mime = exportFormatSelect ? exportFormatSelect.value : 'image/png';
      const extMap = { 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg' };
      const ext = extMap[mime] || 'png';
      const quality = mime === 'image/png' ? undefined : 0.95;

      const { width, height, imageData } = currentPreviewFrame;
      const copy = new ImageData(new Uint8ClampedArray(imageData.data), width, height);
      applyRemovalToImageData(watermarkEngine, copy, width, height, currentBase, currentSettings);

      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').putImageData(copy, 0, 0);

      const blob = await new Promise(r => canvas.toBlob(r, mime, quality));
      if (!blob) {
        throw new Error(`Canvas ${ext.toUpperCase()} Blob creation failed.`);
      }

      const originalUrl = URL.createObjectURL(currentFile);
      const url = URL.createObjectURL(blob);
      activeSingleObjectUrls.add(originalUrl);
      activeSingleObjectUrls.add(url);

      const downloadName = generateUniqueCleanName(currentFile.name, new Set(), ext);
      const formatLabel = ext.toUpperCase();

      // Sync exported edit back to batch queue when launched from a batch item
      if (openedFromBatch && editingBatchItemId != null) {
        await syncCurrentEditToBatch({ force: true });
      }

      const backBatchBtnHtml = openedFromBatch
        ? `<button type="button" id="btn-results-back-to-batch" class="btn btn-secondary text-xs"><span>Back to Batch</span></button>`
        : '';

      resultsArea.classList.remove('hidden');
      resultsArea.innerHTML = `
        <div class="card">
          <h3 class="font-bold text-center mb-4">Your Clean Photo Is Ready (${width} &times; ${height}px)</h3>
          <div class="cm-wipe-stage" id="result-compare-stage" style="max-width: 560px; margin: 0 auto 1.15rem;">
            <img src="${originalUrl}" alt="Original image with watermark (${width}x${height}px)" />
            <div class="cm-wipe-after">
              <img src="${url}" alt="Cleaned result image without watermark" />
            </div>
            <span class="cm-wipe-label left">Original</span>
            <span class="cm-wipe-label right">Cleaned (${formatLabel})</span>
            <div class="cm-wipe-divider"></div>
            <div class="cm-wipe-handle" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="margin-left:-6px;"><polyline points="9 18 15 12 9 6"/></svg>
            </div>
            <input type="range" class="cm-wipe-range" min="0" max="100" value="50" aria-label="Before and after exported image comparison" />
          </div>
          <div class="tuner-actions">
            <a href="${url}" class="btn btn-primary btn-download-single">
              ${SVG_ICONS.download}
              <span>Download ${formatLabel}</span>
            </a>
            <button type="button" id="btn-back-to-tuner" class="btn btn-secondary text-xs">
              ${SVG_ICONS.sliders}
              <span>Adjust in Studio</span>
            </button>
            ${backBatchBtnHtml}
            <button type="button" id="btn-results-new" class="btn btn-danger-ghost text-xs">
              <span>Clean Another Image</span>
            </button>
          </div>
        </div>
      `;

      const dlLink = resultsArea.querySelector('.btn-download-single');
      if (dlLink) dlLink.download = downloadName;

      initWipeStage(document.getElementById('result-compare-stage'));

      document.getElementById('btn-back-to-tuner')?.addEventListener('click', () => {
        resultsArea.classList.add('hidden');
        tunerContainer.classList.remove('hidden');
        renderTuner();
        smoothScrollTo(tunerContainer);
      });

      document.getElementById('btn-results-back-to-batch')?.addEventListener('click', returnToBatchView);

      document.getElementById('btn-results-new')?.addEventListener('click', clearCurrentSingleImage);

      smoothScrollTo(resultsArea);
    } catch (err) {
      console.error(err);
      tunerContainer.classList.remove('hidden');
      showBatchValidationAlert('Error exporting image: ' + (err && err.message ? err.message : 'Export failed.'));
    } finally {
      hideStudioLoader();
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas = null;
      }
      isExporting = false;
    }
  });
}

// ── GitHub Star Count Fetcher ──
/* async function fetchGitHubStars() {
  const starCountEl = document.getElementById('star-count-num');
  if (!starCountEl) return;
  try {
    const res = await fetch('https://api.github.com/repos/ishara-madu/gemini-watermark-remover');
    if (res.ok) {
      const data = await res.json();
      if (typeof data.stargazers_count === 'number') {
        starCountEl.textContent = data.stargazers_count;
      }
    }
  } catch (e) {
    console.warn('Could not fetch GitHub star count:', e);
  }
} */

document.addEventListener('DOMContentLoaded', () => {
  // fetchGitHubStars();
  initMobileMenu();
});

// ── Mobile Hamburger Menu & Navbar Interactions ──
function initMobileMenu() {
  const menuBtn = document.getElementById('mobile-menu-btn');
  const headerActions = document.getElementById('header-actions');
  if (!menuBtn || !headerActions) return;

  const iconHamburger = menuBtn.querySelector('.icon-hamburger');
  const iconClose = menuBtn.querySelector('.icon-close');

  const closeMenu = () => {
    headerActions.classList.remove('open');
    menuBtn.classList.remove('active');
    menuBtn.setAttribute('aria-expanded', 'false');
    if (iconHamburger && iconClose) {
      iconHamburger.classList.remove('hidden');
      iconClose.classList.add('hidden');
    }
  };

  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = headerActions.classList.toggle('open');
    menuBtn.classList.toggle('active', isOpen);
    menuBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (iconHamburger && iconClose) {
      iconHamburger.classList.toggle('hidden', isOpen);
      iconClose.classList.toggle('hidden', !isOpen);
    }
  });

  headerActions.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => {
      closeMenu();
    });
  });

  document.addEventListener('click', (e) => {
    if (!headerActions.contains(e.target) && !menuBtn.contains(e.target)) {
      closeMenu();
    }
  });
}
