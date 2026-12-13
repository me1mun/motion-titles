"use strict";

const canvas = document.querySelector("#preview");
const ctx = canvas.getContext("2d");
const nickname = document.querySelector("#nickname");
const leftCaption = document.querySelector("#left");
const rightCaption = document.querySelector("#right");
const fontChoice = document.querySelector("#font-choice");

const timeline = document.querySelector("#timeline");
const time = document.querySelector("#time");
const playButton = document.querySelector("#play");
const restartButton = document.querySelector("#restart");

const FPS = 60;
const rateField = document.querySelector("#export-fps");
const lengthField = document.querySelector("#export-duration");
const clipInfo = document.querySelector("#clip-info");
let previewRate = Number(rateField.value);
let lastFrame = Number(timeline.max);
const CENTER = canvas.width / 2;
const TARGET_TITLE_WIDTH = canvas.width / 3;
const MAX_TITLE_WIDTH = canvas.width * 0.8;
const MIN_CAPTION_WIDTH = canvas.width / 3;
const TITLE_CAP_HEIGHT = 130;
const FRIEND_WIDTH = 170;
const FRIEND_BASELINE = 748;
const TITLE_BASELINE = 894;
const CAPTION_GAP = 40;
const ORANGE = "#fa951e";
const LABEL_FACE = "UAF Comp Ultra";
const TITLE_FACES = [
  { family: "UAF Ultra", label: "Ultra" },
  { family: "UAF Wide Ultra", label: "Wide Ultra" },
  { family: "UAF Expanded Ultra", label: "Expanded Ultra" },
];
const CAPTION_FACES = ["UAF Bold", "UAF Cond Bold", "UAF Comp Bold"];

const FRIEND_MOTION = { start: 0, duration: 24, travel: 174 };
const NAME_MOTION = { start: 12, duration: 24, travel: 174 };
const CAPTION_MOTION = { start: 30, duration: 32 };
const HOLD_FRAME = CAPTION_MOTION.start + CAPTION_MOTION.duration;

const maskCanvas = document.createElement("canvas");
const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

let layout;
let fontWarning = "";
let frame = lastFrame;
let animationRequest = null;

function fontStyle(family, size) {
  return `${size}px "${family}", "UAF Ultra", sans-serif`;
}

function measure(text, family, size) {
  ctx.font = fontStyle(family, size);
  const ink = ctx.measureText(text);
  return {
    text,
    family,
    size,
    left: ink.actualBoundingBoxLeft,
    width: ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight,
    ascent: ink.actualBoundingBoxAscent,
    descent: ink.actualBoundingBoxDescent,
  };
}

function fontSize(family, capHeight) {
  ctx.font = fontStyle(family, 100);
  return capHeight * 100 / ctx.measureText("Н").actualBoundingBoxAscent;
}

function captionLines(value) {
  const [first = "", ...rest] = value.trim().split(/\r?\n/);
  return [first.trim(), rest.map(line => line.trim()).filter(Boolean).join(" ")].filter(Boolean);
}

function captionBlock(lines, family, size) {
  const metrics = lines.map(line => measure(line.toLocaleUpperCase("uk"), family, size));
  const width = Math.max(0, ...metrics.map(line => line.width));
  return { metrics, width, scale: 1 };
}

function captionVariants(leftLines, rightLines) {
  return CAPTION_FACES.map(family => {
    const size = fontSize(family, 23);
    const left = captionBlock(leftLines, family, size);
    const right = captionBlock(rightLines, family, size);
    const gap = left.width && right.width ? CAPTION_GAP : 0;
    return { left, right, width: left.width + right.width + gap, gap };
  });
}

function pickNickname(text, targetWidth) {
  const fits = TITLE_FACES.map(({ family, label }) => ({
    ...measure(text, family, fontSize(family, TITLE_CAP_HEIGHT)),
    label,
    scale: 1,
  }));
  const chosen = fits.find(candidate => candidate.width >= targetWidth) ?? fits.at(-1);
  if (chosen.width > MAX_TITLE_WIDTH) {
    const size = chosen.size * MAX_TITLE_WIDTH / chosen.width;
    const fitted = { ...chosen, ...measure(text, chosen.family, size) };
    fitted.scale = MAX_TITLE_WIDTH / fitted.width;
    return fitted;
  }
  return chosen;
}

function updateLayout() {
  const text = nickname.value.trim().toLocaleUpperCase("uk");
  const label = measure("ДРУГ", LABEL_FACE, fontSize(LABEL_FACE, 74));
  label.scale = FRIEND_WIDTH / label.width;
  const variants = captionVariants(captionLines(leftCaption.value), captionLines(rightCaption.value));
  const narrowest = variants.at(-1);
  let title = text ? pickNickname(text, TARGET_TITLE_WIDTH) : null;
  let captionWidth = title ? Math.max(MIN_CAPTION_WIDTH, roundedTitleWidth(title)) : MAX_TITLE_WIDTH;
  if (title && narrowest.width > captionWidth) {
    const minWidth = Math.min(MAX_TITLE_WIDTH, Math.ceil(narrowest.width / 2) * 2);
    title = pickNickname(text, minWidth);
    captionWidth = Math.max(minWidth, roundedTitleWidth(title));
  }
  const captions = variants.find(variant => variant.width <= captionWidth) ?? narrowest;
  const scale = captions.width > captionWidth
    ? (captionWidth - captions.gap) / (captions.width - captions.gap)
    : 1;
  const { left, right } = captions;
  left.scale = right.scale = scale;
  left.width *= scale;
  right.width *= scale;
  const friendBaseline = title ? clearFriendBaseline(label, title) : FRIEND_BASELINE;
  layout = { label, title, left, right, captionWidth, friendBaseline };

  fontChoice.textContent = fontWarning || (title ? `UAF Sans ${title.label}` : "Enter a nickname");
  drawFrame();
}

function drawLine(line, left, baseline, scale = 1, target = ctx) {
  target.save();
  target.translate(left, baseline);
  target.scale(scale, 1);
  target.font = fontStyle(line.family, line.size);
  target.fillText(line.text, line.left, 0);
  target.restore();
}

function centeredLeft(line) {
  return CENTER - line.width * line.scale / 2;
}

function inkMask(line, baseline, left, top) {
  const { width, height } = maskCanvas;
  maskCtx.clearRect(0, 0, width, height);
  drawLine(line, centeredLeft(line) - left, baseline - top, line.scale, maskCtx);
  return maskCtx.getImageData(0, 0, width, height).data;
}

function inkOverlaps(labelInk, titleInk, offset) {
  for (let alpha = offset + 3; alpha < labelInk.length; alpha += 4) {
    if (labelInk[alpha] && titleInk[alpha - offset]) return true;
  }
  return false;
}

function clearFriendBaseline(label, title) {
  const titleTop = TITLE_BASELINE - title.ascent;
  const labelBottom = FRIEND_BASELINE + label.descent;
  if (titleTop >= labelBottom) return FRIEND_BASELINE;

  // Compare rendered glyphs only in the area the label can occupy.
  const left = Math.floor(centeredLeft(label)) - 1;
  const top = Math.floor(Math.min(titleTop, FRIEND_BASELINE - label.ascent)) - 1;
  maskCanvas.width = FRIEND_WIDTH + 2;
  maskCanvas.height = Math.ceil(labelBottom) - top + 1;
  const labelInk = inkMask(label, FRIEND_BASELINE, left, top);
  const titleInk = inkMask(title, TITLE_BASELINE, left, top);
  const stride = maskCanvas.width * 4;
  let lift = 0;
  while (inkOverlaps(labelInk, titleInk, lift * stride)) lift++;
  return FRIEND_BASELINE - lift;
}

function progress(motion, position) {
  return Math.min(1, Math.max(0, (position - motion.start) / motion.duration));
}

function drawCenter(target, line, baseline, motion, position) {
  const elapsed = progress(motion, position);
  if (elapsed === 0) return;
  target.save();
  target.globalAlpha = 1 - (1 - elapsed) ** 2;
  drawLine(line, centeredLeft(line), baseline + motion.travel * (1 - elapsed) ** 3.6, line.scale, target);
  target.restore();
}

function drawCaptions(target, composition, position) {
  const elapsed = progress(CAPTION_MOTION, position);
  if (elapsed === 0) return;
  const remaining = (1 - elapsed) ** 3.6;
  const { left, right } = composition;
  const [leftEdge, rightEdge] = captionEdges(composition);

  target.save();
  target.beginPath();
  target.rect(leftEdge, 0, rightEdge - leftEdge, canvas.height);
  target.clip();
  left.metrics.forEach((line, row) => {
    drawLine(line, leftEdge - left.width * remaining, 969 + row * 36, left.scale, target);
  });
  right.metrics.forEach((line, row) => {
    drawLine(line, rightEdge - line.width * right.scale + right.width * remaining, 969 + row * 36, right.scale, target);
  });
  target.restore();
}

function roundedTitleWidth(title) {
  return 2 * Math.floor(title.width * title.scale / 2);
}

function captionEdges(composition = layout) {
  const halfWidth = composition.captionWidth / 2;
  return [CENTER - halfWidth, CENTER + halfWidth];
}

function drawTitle(target, composition, position) {
  const { label, title, friendBaseline } = composition;
  target.fillStyle = ORANGE;
  if (title) {
    drawCaptions(target, composition, position);
    drawCenter(target, title, TITLE_BASELINE, NAME_MOTION, position);
  }
  drawCenter(target, label, friendBaseline, FRIEND_MOTION, position);
}

function drawFrame() {
  if (!layout) return;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawTitle(ctx, layout, frame * FPS / previewRate);

}

function showFrame(nextFrame) {
  frame = nextFrame;
  timeline.value = frame;
  time.value = `${String(frame + 1).padStart(3, "0")} / ${lastFrame + 1}`;
  timeline.setAttribute("aria-valuetext", `Frame ${frame + 1} of ${lastFrame + 1}`);
  drawFrame();
}

function pause() {
  if (animationRequest !== null) cancelAnimationFrame(animationRequest);
  animationRequest = null;
  playButton.querySelector("span").textContent = "Play";
  playButton.querySelector("use").setAttribute("href", "#i-play");
}

function play() {
  const startFrame = frame === lastFrame ? 0 : frame;
  const startTime = performance.now();
  showFrame(startFrame);
  playButton.querySelector("span").textContent = "Pause";
  playButton.querySelector("use").setAttribute("href", "#i-pause");

  function tick(now) {
    const nextFrame = Math.min(lastFrame, startFrame + Math.floor(Math.max(0, now - startTime) * previewRate / 1000));
    if (nextFrame !== frame) showFrame(nextFrame);
    if ((now - startTime) * previewRate >= (lastFrame + 1 - startFrame) * 1000) pause();
    else animationRequest = requestAnimationFrame(tick);
  }
  animationRequest = requestAnimationFrame(tick);
}

playButton.addEventListener("click", () => {
  if (animationRequest === null) play();
  else pause();
});
restartButton.addEventListener("click", () => {
  pause();
  showFrame(0);
  play();
});
timeline.addEventListener("input", () => {
  pause();
  showFrame(Number(timeline.value));
});
function syncTimeline() {
  const rate = Number(rateField.value);
  const count = Math.round(lengthField.valueAsNumber * rate);
  lengthField.setCustomValidity("");
  if (!Number.isSafeInteger(count) || count < 1) {
    pause();
    clipInfo.textContent = "—";
    return;
  }
  const playing = animationRequest !== null;
  const atEnd = frame === lastFrame && !playing;
  const position = Math.round(frame * rate / previewRate);
  pause();
  previewRate = rate;
  lastFrame = count - 1;
  timeline.max = lastFrame;
  clipInfo.textContent = rate + " fps · " + Number((count / rate).toFixed(3)) + " s";
  showFrame(atEnd ? lastFrame : Math.min(position, lastFrame));
  if (playing && frame < lastFrame) play();
}
rateField.addEventListener("change", syncTimeline);
lengthField.addEventListener("input", syncTimeline);
syncTimeline();

for (const field of [nickname, leftCaption, rightCaption]) {
  field.addEventListener("input", () => {
    if (layout) updateLayout();
  });
}

for (const field of [leftCaption, rightCaption]) {
  field.addEventListener("blur", () => {
    field.value = captionLines(field.value).join("\n");
  });
}

async function startPreview() {
  const families = [...TITLE_FACES.map(face => face.family), LABEL_FACE, ...CAPTION_FACES];
  const loads = families.map(async family => {
    const faces = await document.fonts.load('100px "' + family + '"', "ПОЗИВНИЙ");
    if (!faces.length) throw new Error("Missing font: " + family);
  });
  const fonts = Promise.allSettled(loads);
  let timer;
  const results = await Promise.race([
    fonts,
    new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); }),
  ]);
  clearTimeout(timer);
  if (!results) {
    fontWarning = "Fallback font";
    fonts.then(settled => {
      if (settled.every(item => item.status === "fulfilled")) fontWarning = "";
      updateLayout();
    });
  }
  const missing = results ? families.filter((_, i) => results[i].status === "rejected") : [];
  if (missing.length) {
    fontWarning = "Fallback font";
    fontChoice.title = "Unavailable: " + missing.join(", ");
    console.warn(fontChoice.title);
  }
  updateLayout();
  showFrame(lastFrame);
  for (const control of [playButton, restartButton, timeline]) control.disabled = false;
}

const previewReady = startPreview();
previewReady.catch(error => {
  fontChoice.textContent = "Preview unavailable";
  document.getElementById("export-status").textContent = error.message;
  console.error(error);
});
