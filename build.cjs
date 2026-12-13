const fs = require("node:fs");
const { Script } = require("node:vm");
process.chdir(__dirname);
const read = path => fs.readFileSync(path,"utf8").replace(/\r\n/g,"\n");
const css = read("style.css").replace(/url\("(fonts\/[^"]+\.otf)"\)/g, (_, path) =>
  'url("data:font/otf;base64,' + fs.readFileSync(path).toString("base64") + '")');
const template = read("editor.template.html");
function inline(files, errorId) {
  const code = files.map(read).join("\n;\n");
  for (const [,id] of code.matchAll(/(?:querySelector\("#|\bel\(")([\w-]+)"\)/g)) {
    if (!template.includes('id="' + id + '"')) throw Error("Missing element " + id);
  }
  const body = '(() => { "use strict"; try {\n' + code +
    '\n} catch (error) { console.error(error); document.getElementById("' + errorId +
    '").textContent = "Editor startup failed: " + error.message; } })();';
  new Script(body, {filename:files.join("+")});
  if (/<\/script/i.test(body)) throw Error("Unsafe closing script tag");
  return "<script>\n" + body + "\n</script>";
}
const scripts = [inline(["preview.js","export.js"], "export-status"), inline(["watermark.js"], "mark-status")];
const html = template.replace("<!-- styles -->", () => "<style>\n" + css + "\n</style>")
  .replace("<!-- editor -->", () => scripts.join("\n"));
fs.writeFileSync("index.html", html);
