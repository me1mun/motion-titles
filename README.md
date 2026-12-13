# Motion Titles

[Open the editor](https://me1mun.github.io/motion-titles/)

Create animated titles and export transparent QuickTime ProRes 4444 files in your browser. Use desktop Chrome or Edge for the save dialog. Video processing runs locally.

For offline use, download the repository, extract it and open index.html.

## Watermarks

Choose Watermark, add or reorder logos in either corner, then select the canvas size and opacity. Export PNG saves a transparent overlay with the matching corps logo. The logo library is bundled in marks.js for offline use.

## Building the editor

Edit editor.template.html, style.css and the JavaScript sources, then run `node build.cjs` and commit the generated index.html with the sources. The page embeds its UI scripts, styles and fonts. Keep marks.js and vendor/ffmpeg-core.js beside the page in their original paths.
