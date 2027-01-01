// 构建使用的图标和网页插图，保留原图透明通道。依赖 Node.js 与 sharp。
const sharp = require('sharp');
const path = require('node:path');
const root = __dirname;
const source = path.join(root, 'orbit-source.png');
const to = (...parts) => path.join(root, ...parts);

async function icon(size, foreground, out) {
  const dimension = Math.round(size * (foreground ? .62 : .86));
  const artwork = await sharp(source).resize(dimension).png().toBuffer();
  const back = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100">
    <defs><linearGradient id="g" x1=".2" y1="0" x2=".85" y2="1"><stop stop-color="#FCFEFF"/><stop offset="1" stop-color="#C9E3FF"/></linearGradient></defs>
    <rect width="100" height="100" rx="24" fill="url(#g)"/></svg>`);
  const img = foreground ? sharp({create:{width:size,height:size,channels:4,background:'#0000'}}) : sharp(back);
  await img.composite([{ input: artwork, gravity:'centre' }]).png().toFile(out);
}
(async () => {
  for (const [name, s] of Object.entries({mdpi:1,hdpi:1.5,xhdpi:2,xxhdpi:3,xxxhdpi:4})) {
    const dir = to('res', 'mipmap-' + name);
    await icon(48 * s, false, path.join(dir,'ic_launcher.png'));
    await icon(108 * s, true, path.join(dir,'ic_launcher_fg.png'));
  }
  await icon(512,false,to('icon_512.png'));
  await sharp(source).resize(512).webp({quality:94,alphaQuality:100,effort:6}).toFile(to('..','static','orbit.webp'));
})().catch(error => { console.error(error); process.exitCode = 1; });
