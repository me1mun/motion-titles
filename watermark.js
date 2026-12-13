(() => {
  const el = id => document.getElementById(id);
  const canvas = el("mark"), ctx = canvas.getContext("2d");
  const library = el("library"), save = el("png"), status = el("mark-status");
  const sides = ["Top left", "Top right"];
  const groups = [["logo_МПБ"], ["logo_60омбр"]];
  const images = new Map();
  let decodeQueue = Promise.resolve();
  let loaded, revision = 0, saving = false, ready = false;

  function loadLibrary() {
    return loaded ??= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.onload = resolve;
      script.onerror = () => { loaded = null; reject(new Error("Logo library unavailable")); };
      script.src = "marks.js";
      document.head.append(script);
    });
  }

  // Keep small, white alpha masks in memory instead of full-size originals.
  function mask(key) {
    if (!images.has(key)) {
      const task = decodeQueue.then(async () => {
        const image = new Image();
        image.src = window.markSources[key];
        await image.decode();
        const tile = document.createElement("canvas");
        tile.width = key.startsWith("logo_") ? 202 : key === "vertical" ? 593 : 626;
        tile.height = key.startsWith("logo_") ? 382 : key === "vertical" ? 155 : 206;
        const c = tile.getContext("2d");
        c.imageSmoothingQuality = "high";
        c.drawImage(image, 0, 0, tile.width, tile.height);
        c.globalCompositeOperation = "source-in";
        c.fillStyle = "white";
        c.fillRect(0, 0, tile.width, tile.height);
        return tile;
      });
      images.set(key, task);
      decodeQueue = task.catch(() => images.delete(key));
    }
    return images.get(key);
  }

  async function draw() {
    const ticket = ++revision;
    ready = false;
    save.disabled = true;
    const size = el("dimensions").querySelector(":checked").value;
    const portrait = size === "portrait";
    const w = portrait ? 1080 : Number(size), h = portrait ? 1920 : 1080;
    const footer = portrait ? "vertical" : "horizontal";
    const opacity = Number(el("opacity").value);
    el("percent").value = opacity + "%";
    el("size-info").textContent = w + " × " + h;
    const count = groups[0].length + groups[1].length;
    const margin = portrait ? 66 : 62;
    const baseScale = (500 + (Math.max(w, h) - 1080) * 0.15) / 626;
    const scale = Math.min(baseScale, (w - margin * 2) / Math.max(1, count * 119 - 18));
    el("layout-note").textContent = "Bottom · Corps logo (automatic)" + (scale < baseScale ? " · Scaled to fit" : "");
    status.textContent = "Loading…";
    try {
      await loadLibrary();
      const keys = [footer, ...groups.flat()];
      const tiles = await Promise.all(keys.map(mask));
      if (ticket !== revision) return;
      canvas.style.setProperty("--ratio", w / h);
      canvas.width = w;
      canvas.height = h;
      ctx.imageSmoothingQuality = "high";
      ctx.globalAlpha = opacity / 100;
      const bottom = tiles[0];
      const bw = Math.round(bottom.width * scale), bh = Math.round(bottom.height * scale);
      const center = w / 2 + (portrait ? 5.5 : -13);
      ctx.drawImage(bottom, Math.round(center - bw / 2), h - (portrait ? 303 : 58) - bh, bw, bh);
      let index = 1;
      groups.forEach((group, side) => group.forEach((_, i) => {
        const inset = margin + Math.round(i * 119 * scale);
        const width = Math.round(101 * scale);
        ctx.drawImage(tiles[index++], side ? w - inset - width : inset, portrait ? 297 : 47, width, Math.round(191 * scale));
      }));
      ready = true;
      save.disabled = saving;
      status.textContent = "";
    } catch {
      if (ticket === revision) status.textContent = "Could not load logos. Reopen Watermark to retry.";
    }
  }

  function button(text, title, action) {
    const b = document.createElement("button");
    const icon = { "+": "plus", "←": "arrow-left", "→": "arrow-right", "×": "x" }[text];
    if (icon) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "icon");
      svg.setAttribute("aria-hidden", "true");
      const use = document.createElementNS(svg.namespaceURI, "use");
      use.setAttribute("href", "#i-" + icon);
      svg.append(use);
      b.append(svg);
    } else b.textContent = text;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.onclick = action;
    return b;
  }

  function logoButton(key, action, compact = false) {
    const name = key.slice(5);
    const b = button(compact ? "" : name, name, action);
    b.className = "logo-choice";
    const icon = document.createElement("span");
    b.prepend(icon);
    loadLibrary().then(() => mask(key)).then(tile => {
      const thumb = document.createElement("canvas");
      thumb.width = 64;
      thumb.height = 121;
      thumb.getContext("2d").drawImage(tile, 0, 0, 64, 121);
      icon.append(thumb);
    }).catch(() => {});
    return b;
  }

  async function choose(side, index) {
    try { await loadLibrary(); } catch { status.textContent = "Logo library unavailable."; return; }
    const group = groups[side];
    el("library-title").textContent = sides[side] + (index === group.length ? " · Add logo" : " · Replace logo");
    const choices = el("choices");
    choices.replaceChildren();
    for (const key of Object.keys(window.markSources).filter(k => k.startsWith("logo_"))) {
      const b = logoButton(key, () => {
        group[index] = key;
        library.close();
        update();
      });
      b.disabled = group.includes(key);
      choices.append(b);
    }
    library.showModal();
  }

  function update() {
    const root = el("corners");
    root.replaceChildren();
    groups.forEach((group, side) => {
      const head = document.createElement("div");
      head.className = "field-heading";
      head.textContent = sides[side];
      const strip = document.createElement("div");
      strip.className = "logo-strip";
      const counter = document.createElement("span");
      counter.textContent = group.length + " / 5";
      head.append(counter);
      root.append(head, strip);
      group.forEach((key, i) => {
        const card = document.createElement("div");
        card.className = "logo-card";
        const replace = logoButton(key, () => choose(side, i), true);

        replace.title = "Change " + key.slice(5);
        replace.setAttribute("aria-label", replace.title);
        const tools = document.createElement("div");
        tools.className = "logo-tools";
        for (const direction of [-1, 1]) {
          const offset = side ? -direction : direction;
          const j = i + offset;
          if (!group[j]) continue;
          tools.append(button(direction < 0 ? "←" : "→", direction < 0 ? "Move left" : "Move right", () => {
            [group[i], group[j]] = [group[j], group[i]];
            update();
          }));
        }
        tools.append(button("×", "Remove " + key.slice(5), () => { group.splice(i, 1); update(); }));
        card.append(replace, tools);
        strip.append(card);
      });
      if (side) strip.replaceChildren(...Array.from(strip.children).reverse());
      if (group.length < 5) {
        const add = button("+", "Add to " + sides[side], () => choose(side, group.length));
        add.className = "add-logo";
        strip.append(add);
      }
    });
    draw();
  }

  el("close-library").onclick = () => library.close();
  el("dimensions").onchange = el("opacity").oninput = draw;
  document.querySelectorAll("nav button").forEach(tab => {
    tab.onclick = () => {
      for (const b of document.querySelectorAll("nav button")) {
        b.setAttribute("aria-pressed", String(b === tab));
        el(b.getAttribute("aria-controls")).hidden = b !== tab;
      }
      if (!el("watermarks").hidden) update();
    };
  });

  save.onclick = async () => {
    saving = save.disabled = true;
    const name = "Watermark-" + canvas.width + "x" + canvas.height + "-" + el("percent").value + ".png";
    try {
      const data = new Promise(resolve => canvas.toBlob(resolve, "image/png"));
      const handle = window.showSaveFilePicker && await window.showSaveFilePicker({
        suggestedName: name, types: [{ description: "PNG", accept: { "image/png": [".png"] } }]
      });
      const blob = await data;
      if (!blob) throw new Error();
      if (handle) {
        const stream = await handle.createWritable();
        await stream.write(blob);
        await stream.close();
      } else {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      }
      status.textContent = handle ? "PNG saved." : "Download started.";
    } catch (error) {
      if (error.name !== "AbortError") status.textContent = "Could not save PNG. Try another location.";
    } finally {
      saving = false;
      save.disabled = !ready;
    }
  };
})();
