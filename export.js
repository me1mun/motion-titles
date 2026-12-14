"use strict";

const exportForm = document.querySelector("#export-form");
const exportButton = document.querySelector("#export-button");
const exportStatus = document.querySelector("#export-status");
const exportProgress = document.querySelector("#export-progress");
const cancelExport = document.querySelector("#cancel-export");
const durationInput = document.querySelector("#export-duration");

let activeExport;
let encoderBundle;

function updateExportProgress(value, message) {
  exportProgress.value = value;
  if (exportStatus.textContent !== message) exportStatus.textContent = message;
}

function loadEncoderBundle() {
  if (!encoderBundle) {
    encoderBundle = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "vendor/ffmpeg-core.js";
      script.onload = () => {
        script.remove();
        if (window.titleEncoderBundle) resolve(window.titleEncoderBundle);
        else reject(new Error("Could not load the encoder."));
      };
      script.onerror = () => {
        script.remove();
        reject(new Error("Could not load the encoder. Check the vendor folder."));
      };
      document.head.append(script);
    }).catch(error => {
      encoderBundle = undefined;
      throw error;
    });
  }
  return encoderBundle;
}

async function prepareFrames(composition, width, fps, frames, signal) {
  const render = document.createElement("canvas");
  render.width = width;
  render.height = width * 9 / 16;
  const target = render.getContext("2d");
  target.scale(width / canvas.width, width / canvas.width);

  const movingFrames = Math.min(frames, Math.ceil(HOLD_FRAME * fps / FPS));
  const tailFrames = frames - movingFrames;
  const animated = [];
  let still;
  for (let index = 0; index < movingFrames + Number(tailFrames > 0); index++) {
    signal.throwIfAborted();
    target.clearRect(0, 0, canvas.width, canvas.height);
    drawTitle(target, composition, index * FPS / fps);
    const png = await new Promise(resolve => render.toBlob(resolve, "image/png"));
    if (!png) throw new Error("Could not prepare a frame.");
    if (index < movingFrames) animated.push(png);
    else still = png;
    updateExportProgress(0.1 * (index + 1) / (movingFrames + Number(tailFrames > 0)), "Preparing frames…");
  }

  return {
    motion: await new Blob(animated).arrayBuffer(),
    still: still ? await still.arrayBuffer() : null,
    movingFrames,
    tailFrames,
  };
}

// This function is evaluated inside the worker. The core is bundled as text
// because local HTML files cannot fetch a neighboring WASM binary.
function encoderWorker() {
  // Only for our faststart MOV: one progressive 4444 track and a single mdat.
  function packProRes(movie, count) {
    const view = new DataView(movie.buffer, movie.byteOffset, movie.byteLength);
    const read = p => view.getUint32(p);
    function check(ok) {
      if (!ok) throw new Error("Unexpected ProRes MOV structure.");
    }
    function find(start, end, name) {
      for (let p = start; p + 8 <= end; p += read(p)) {
        check(read(p) >= 8 && p + read(p) <= end);
        if (String.fromCharCode(...movie.subarray(p + 4, p + 8)) === name) return p;
      }
      throw new Error("Missing MOV atom: " + name);
    }
    const mdat = find(0, movie.length, "mdat");
    const parents = [];
    let start = 0, end = mdat;
    for (const name of ["moov", "trak", "mdia", "minf", "stbl"]) {
      const p = find(start, end, name);
      parents.push(p);
      start = p + 8;
      end = p + read(p);
    }
    const sizes = find(start, end, "stsz");
    const chunks = find(start, end, "stsc");
    const offsets = find(start, end, "stco");
    const desc = find(start, end, "stsd");
    const entry = desc + 16;
    const [moov, trak, mdia, minf] = parents;
    const child = (box, name) => find(box + 8, box + read(box), name);
    const vmhd = child(minf, "vmhd");
    const tkhd = child(trak, "tkhd");
    const fixedSize = read(sizes + 12);
    check(read(entry + 4) === 0x61703468 && read(sizes + 16) === count);
    check(read(sizes) === 20 + (fixedSize ? 0 : 4 * count));
    check(read(vmhd) === 20 && read(entry) >= 86);
    check(chunks + read(chunks) === sizes && sizes + read(sizes) === offsets);
    check(mdat + read(mdat) === movie.length && entry + read(entry) === desc + read(desc));

    // Emit one chunk per frame. Keep the compressed pictures unchanged.
    const lengths = new Uint32Array(count);
    let src = mdat + 8, total = 0;
    for (let i = 0; i < count; i++) {
      const n = read(src);
      check(n === (fixedSize || read(sizes + 20 + 4 * i)) && n >= 28 && src + n <= movie.length);
      check(read(src + 4) === 0x69637066 && view.getUint16(src + 10) <= 1);
      check(movie[src + 20] === 0xc0 && (movie[src + 25] & 15) === 2);
      lengths[i] = Math.ceil((n + 50) / 16) * 16;
      total += lengths[i];
      src += n;
    }
    check(src === movie.length);
    const extra = [];
    const extensions = entry + 86;
    for (let p = extensions; p < entry + read(entry); p += read(p)) {
      check(read(p) >= 8 && p + read(p) <= entry + read(entry));
      const type = read(p + 4);
      if (![0x636f6c72, 0x6669656c, 0x70617370].includes(type)) extra.push(...movie.subarray(p,p + read(p)));
    }
    // Media Encoder writes colr, fiel and pasp in that order.
    const width = view.getUint16(entry + 32);
    const spacing = [0, 0, width >> 8, width & 255];
    extra.unshift(0,0,0,18, 99,111,108,114, 110,99,108,99, 0,1,0,1,0,1,
                  0,0,0,10, 102,105,101,108, 1,0,
                  0,0,0,16, 112,97,115,112, ...spacing, ...spacing);
    const delta = extensions + extra.length - (entry + read(entry));
    const newChunks = chunks + delta;
    const newSizes = newChunks + 28;
    const newOffsets = newSizes + 20 + count * 4;
    const after = newOffsets + 16 + 4 * count;
    const oldAfter = offsets + read(offsets);
    const growth = after - oldAfter;
    // Replace FFmpeg's trailing wide atom with free + wide, keeping mdat
    // on the same 1 MiB payload boundary as the reference QuickTime file.
    const headerEnd = moov + read(moov);
    check(headerEnd <= mdat && oldAfter <= headerEnd);
    const free = headerEnd + growth;
    const first = Math.ceil((free + 24) / 1048576) * 1048576;
    check(first + total < 2 ** 32);
    const out = new Uint8Array(first + total);
    const dest = new DataView(out.buffer);
    const put = (p, n) => dest.setUint32(p, n);
    out.set(movie.subarray(0, extensions));
    // QuickTime Dither Copy and neutral operation colour.
    dest.setUint16(vmhd + 12, 0x40);
    for (const offset of [14,16,18]) dest.setUint16(vmhd + offset, 0x8000);
    out[tkhd + 11] = 0x0f;
    const now = Math.floor(Date.now() / 1000) + 2082844800;
    for (const atom of [child(moov, "mvhd"), tkhd, child(mdia, "mdhd")]) {
      if (movie[atom + 8] === 0) {
        put(atom + 12, now);
        put(atom + 16, now);
      }
    }
    // Image description version and quality fields. Retain the actual vendor.
    dest.setUint16(entry + 16, 1);
    put(entry + 24, 0);
    put(entry + 28, 1023);
    out.set(extra, extensions);
    out.set(movie.subarray(entry + read(entry), chunks), extensions + extra.length);
    for (const p of parents) put(p, read(p) + growth);
    put(desc, read(desc) + delta);
    put(entry, read(entry) + delta);
    out.set(movie.subarray(chunks, chunks + 28), newChunks);
    put(newChunks, 28);
    put(newChunks + 12, 1);
    put(newChunks + 16, 1);
    put(newChunks + 20, 1);
    put(newChunks + 24, 1);
    out.set(movie.subarray(sizes, sizes + 20), newSizes);
    put(newSizes, 20 + count * 4);
    put(newSizes + 12, 0);
    out.set(movie.subarray(offsets, offsets + 16), newOffsets);
    put(newOffsets, 16 + count * 4);
    put(newOffsets + 12, count);
    out.set(movie.subarray(oldAfter, headerEnd), after);
    put(free, first - 16 - free);
    put(free + 4, 0x66726565);
    put(first - 16, 8);
    put(first - 12, 0x77696465);
    put(first - 8, total + 8);
    put(first - 4, 0x6d646174);
    src = mdat + 8;
    let target = first;
    for (let i = 0; i < count; i++) {
      const n = read(src);
      put(newSizes + 20 + 4 * i, lengths[i]);
      put(newOffsets + 16 + 4 * i, target);
      out.set(movie.subarray(src, src + n), target);
      put(target, lengths[i]);
      dest.setUint16(target + 10, 1);
      out.set([1, 1, 1, 2], target + 22);
      src += n;
      target += lengths[i];
    }
    // Reject a broken index before the browser opens the output for writing.
    check(target === out.length && dest.getUint32(moov) + moov === free);
    for (let i = 0; i < count; i++) {
      const pos = dest.getUint32(newOffsets + 16 + 4 * i);
      const size = dest.getUint32(newSizes + 20 + 4 * i);
      const next = i + 1 === count ? out.length : dest.getUint32(newOffsets + 20 + 4 * i);
      check(pos % 16 === 0 && pos + size === next && dest.getUint32(pos) === size);
      check(dest.getUint32(pos + 4) === 0x69637066 && (out[pos + 25] & 15) === 2);
    }
    return out;
  }

  self.onmessage = async ({ data }) => {
    try {
      const { wasm, motion, still, fps, movingFrames, tailFrames } = data;
      const core = await createFFmpegCore({ wasmBinary: wasm });
      let log = "";
      const execute = (args, reportFrame) => {
        log = "";
        core.setLogger(({ message, type }) => {
          if (type === "stderr") log = (log + message + "\n").slice(-2000);
          const frame = /^frame=\s*(\d+)$/m.exec(message);
          if (frame && reportFrame) self.postMessage({ frame: Number(frame[1]) });
        });
        const result = core.exec(...args);
        core.reset();
        if (result !== 0) throw new Error(log || "FFmpeg exited with an error.");
      };

      const format = [
        "-video_track_timescale", String(fps), "-movie_timescale", String(fps),
      ];
      const encode = (input, frames, output, reportFrame) => execute([
        "-hide_banner", "-loglevel", "error", "-progress", "pipe:1",
        "-f", "image2pipe", "-framerate", String(fps), "-c:v", "png", "-i", input,
        "-filter_threads", "1", "-vf", "scale=out_color_matrix=bt709,format=yuva444p10le",
        "-frames:v", String(frames), "-c:v", "prores_ks", "-threads", "1",
        "-profile:v", "4444", "-tag:v", "ap4h", "-alpha_bits", "16",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        ...format, "-movflags", "+faststart", output,
      ], reportFrame);

      core.FS.writeFile("motion.png", new Uint8Array(motion));
      encode("motion.png", movingFrames, still ? "motion.mov" : "result.mov", true);
      core.FS.unlink("motion.png");

      if (still) {
        core.FS.writeFile("still.png", new Uint8Array(still));
        encode("still.png", 1, "still.mov", false);
        core.FS.unlink("still.png");
        self.postMessage({ assembling: true });

        // The hold reuses one encoded frame, with the duration rounded at
        // each boundary so fractional frame rates stay on the same timeline.
        const boundary = frame => Math.round(frame * 1_000_000 / fps);
        const playlist = [
          "ffconcat version 1.0",
          "file motion.mov",
          "duration " + boundary(movingFrames) + "us",
        ];
        for (let index = movingFrames; index < movingFrames + tailFrames; index++) {
          playlist.push("file still.mov", "duration " + (boundary(index + 1) - boundary(index)) + "us");
        }
        core.FS.writeFile("timeline.txt", new TextEncoder().encode(playlist.join("\n") + "\n"));
        execute([
          "-hide_banner", "-loglevel", "error",
          "-f", "concat", "-i", "timeline.txt", "-map", "0:v:0", "-c:v", "copy",
          ...format, "-movflags", "+faststart", "result.mov",
        ], false);
      }

      const raw = core.FS.readFile("result.mov");
      const output = packProRes(raw, movingFrames + tailFrames);
      self.postMessage({ output }, [output.buffer]);
    } catch (error) {
      self.postMessage({ error: error.message });
    }
  };
}

function encodeMovie(bundle, input, fps, signal) {
  signal.throwIfAborted();
  let wasm;
  if (Uint8Array.fromBase64) wasm = Uint8Array.fromBase64(bundle.wasm);
  else {
    const decoded = atob(bundle.wasm);
    wasm = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) wasm[i] = decoded.charCodeAt(i);
  }
  const url = URL.createObjectURL(new Blob([bundle.script, "\n(", encoderWorker.toString(), ")();"], {
    type: "text/javascript",
  }));
  return new Promise((resolve, reject) => {
    const worker = new Worker(url);
    const cancel = () => finish(reject, signal.reason);
    function finish(callback, value) {
      signal.removeEventListener("abort", cancel);
      worker.terminate();
      callback(value);
    }
    signal.addEventListener("abort", cancel, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.error) {
        console.error(data.error);
        finish(reject, new Error("Could not encode the MOV."));
      } else if (data.output) finish(resolve, data.output);
      else if (data.assembling) updateExportProgress(0.94, "Assembling MOV…");
      else if (Number.isFinite(data.frame)) {
        updateExportProgress(0.1 + 0.8 * Math.min(1, data.frame / input.movingFrames), "Encoding ProRes 4444…");
      }
    };
    worker.onerror = event => finish(reject, new Error(event.message || "Could not start the encoder."));
    worker.onmessageerror = () => finish(reject, new Error("Could not get the MOV from the encoder."));
    const buffers = [wasm.buffer, input.motion];
    if (input.still) buffers.push(input.still);
    worker.postMessage({ wasm, fps, ...input }, buffers);
  }).finally(() => URL.revokeObjectURL(url));
}

async function writeMovie(file, bytes) {
  const stream = await file.createWritable();
  try {
    await stream.write(bytes);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}

exportForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (activeExport || exportButton.disabled || !layout) return;
  const data = new FormData(exportForm);
  const fps = Number(data.get("fps"));
  const width = Number(data.get("width"));
  const frames = Math.round(Number(data.get("duration")) * fps);
  if (!Number.isSafeInteger(frames) || frames < 1) {
    durationInput.setCustomValidity("Enter a duration of at least one frame.");
    durationInput.reportValidity();
    return;
  }

  const composition = layout;
  const name = (nickname.value.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "_") || "Title") + ".mov";
  const controller = new AbortController();
  const { signal } = controller;
  activeExport = controller;
  exportButton.disabled = true;
  exportStatus.textContent = "";
  try {
    const file = typeof window.showSaveFilePicker === "function" ? await window.showSaveFilePicker({
      suggestedName: name,
      id: "uaf-motion-title-mov",
      types: [{ description: "QuickTime MOV", accept: { "video/quicktime": [".mov"] } }],
      excludeAcceptAllOption: true,
    }) : null;

    cancelExport.hidden = exportProgress.hidden = false;
    cancelExport.disabled = false;
    updateExportProgress(0, "Preparing frames…");
    const [bundle, input] = await Promise.all([
      loadEncoderBundle(),
      prepareFrames(composition, width, fps, frames, signal),
    ]);
    signal.throwIfAborted();
    updateExportProgress(0.1, "Encoding ProRes 4444…");
    const movie = await encodeMovie(bundle, input, fps, signal);
    signal.throwIfAborted();
    cancelExport.disabled = true;
    updateExportProgress(0.98, "Saving MOV…");
    if (file) {
      await writeMovie(file, movie);
      updateExportProgress(1, "MOV saved.");
    } else {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([movie], { type: "video/quicktime" }));
      link.download = name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      updateExportProgress(1, "Download started.");
    }
  } catch (error) {
    controller.abort();
    exportStatus.textContent = error.name === "AbortError" ? "Export canceled." : error.message;
  } finally {
    activeExport = undefined;
    exportButton.disabled = false;
    cancelExport.hidden = exportProgress.hidden = true;
  }
});

durationInput.addEventListener("input", () => durationInput.setCustomValidity(""));
cancelExport.addEventListener("click", () => {
  cancelExport.disabled = true;
  activeExport?.abort();
});

previewReady.then(() => {
  exportButton.disabled = false;
}).catch(() => { /* startPreview displays the error. */ });
