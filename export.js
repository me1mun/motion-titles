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
  function correctProResHeaders(movie, expectedFrames) {
    const view = new DataView(movie.buffer, movie.byteOffset, movie.byteLength);
    let frameCount = 0;

    for (let box = 0; box < view.byteLength;) {
      const available = view.byteLength - box;
      if (available < 8) throw new Error("Incomplete QuickTime box.");
      const size = view.getUint32(box);
      const headerSize = size === 1 ? 16 : 8;
      if (available < headerSize) throw new Error("Incomplete QuickTime box header.");
      const boxSize = size === 1 ? Number(view.getBigUint64(box + 8)) : size || available;
      if (boxSize < headerSize || boxSize > available) throw new Error("Invalid QuickTime box size.");
      const end = box + boxSize;

      // This MOV has one video track. Its mdat payload contains consecutive
      // ProRes samples, each starting with its own length and the icpf tag.
      if (view.getUint32(box + 4) === 0x6d646174) {
        for (let sample = box + headerSize; sample < end;) {
          if (end - sample < 28 || view.getUint32(sample + 4) !== 0x69637066) {
            throw new Error("Expected a ProRes frame in the MOV.");
          }
          const sampleSize = view.getUint32(sample);
          const frameHeaderSize = view.getUint16(sample + 8);
          const version = view.getUint16(sample + 10);
          const chroma = movie[sample + 20] >> 6;
          const alpha = movie[sample + 25] & 0x0f;
          if (frameHeaderSize < 20 || sampleSize < frameHeaderSize + 8 || sampleSize > end - sample
              || version > 1 || chroma !== 3 || alpha !== 2) {
            throw new Error("Invalid ProRes 4444 frame header.");
          }

          if (version === 0) {
            // FFmpeg 5.1 writes version 0 and sets a reserved bit. Apply the
            // upstream RDD 36 header corrections without touching frame data.
            view.setUint16(sample + 10, 1);
            movie[sample + 25] = alpha;
          }
          frameCount++;
          sample += sampleSize;
        }
      }
      box = end;
    }

    if (frameCount !== expectedFrames) throw new Error("Unexpected number of ProRes frames.");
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
        "-video_track_timescale", "60000", "-movie_timescale", "60000",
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

      const output = core.FS.readFile("result.mov");
      correctProResHeaders(output, movingFrames + tailFrames);
      self.postMessage({ output }, [output.buffer]);
    } catch (error) {
      self.postMessage({ error: error.message });
    }
  };
}

function encodeMovie(bundle, input, fps, signal) {
  signal.throwIfAborted();
  const wasm = Uint8Array.fromBase64(bundle.wasm);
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
    const file = await window.showSaveFilePicker({
      suggestedName: name,
      id: "uaf-motion-title-mov",
      types: [{ description: "QuickTime MOV", accept: { "video/quicktime": [".mov"] } }],
      excludeAcceptAllOption: true,
    });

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
    await writeMovie(file, movie);
    updateExportProgress(1, "MOV saved.");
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
  if (typeof window.showSaveFilePicker === "function") exportButton.disabled = false;
  else exportStatus.textContent = "Open this page in Chrome or Edge to export.";
}).catch(() => {});

