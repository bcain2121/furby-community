import fs from 'node:fs';
import path from 'node:path';

// Build-time only. The runtime selects a bundled alias; it never downloads executable artwork.
const [catalogFile, destination] = process.argv.slice(2);
if (!catalogFile || !destination) throw Error('Expected catalog and output directory');
const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
if (catalog.shapes.length !== 36 || catalog.colors.length !== 16 || catalog.glasses.length !== 5)
  throw Error('Review launcher capacity before changing the appearance catalog');
fs.rmSync(destination, { recursive: true, force: true });
for (const dir of ['res/drawable', 'res/mipmap-anydpi-v26'])
  fs.mkdirSync(path.join(destination, dir), { recursive: true });
const escape = (s) =>
  String(s).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
const mix = (hex, target, amount) =>
  '#' +
  hex
    .slice(1)
    .match(/../g)
    .map((c) =>
      Math.round(parseInt(c, 16) * (1 - amount) + target * amount)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');
const painted = (d, color, stroke = 0) =>
  `<path android:pathData="${escape(d)}" ${stroke ? `android:fillColor="#00000000" android:strokeColor="${color}" android:strokeWidth="${stroke}" android:strokeLineCap="round" android:strokeLineJoin="round"` : `android:fillColor="${color}"`}/>`;
const gradient = (d, colors, x1 = 15, y1 = 15, x2 = 85, y2 = 95) =>
  `<path android:pathData="${escape(d)}"><aapt:attr name="android:fillColor"><gradient android:type="linear" android:startX="${x1}" android:startY="${y1}" android:endX="${x2}" android:endY="${y2}">${colors.map((c, i) => `<item android:color="${c}" android:offset="${i / (colors.length - 1)}"/>`).join('')}</gradient></aapt:attr></path>`;
const aliases = [];
for (const shape of catalog.shapes)
  for (const color of catalog.colors)
    for (const glasses of catalog.glasses) {
      const id = `${shape.id.replaceAll('-', '_')}_${color.hex.slice(1).toLowerCase()}_${glasses.id.replaceAll('-', '_')}`;
      let art = `<group android:translateY="1.2">${painted(shape.path, '#21000000')}</group>`;
      art += gradient(shape.path, [mix(color.hex, 255, 0.28), color.hex, mix(color.hex, 0, 0.18)]);
      if (shape.detail) art += painted(shape.detail, '#2e000000', 1.65);
      if (shape.stem)
        art += painted(shape.stem, '#82644B', shape.stem.trim().endsWith('Z') ? 0 : 3.4);
      if (shape.leaf) art += gradient(shape.leaf, ['#ACCE8D', '#608D6E'], 30, 5, 65, 35);
      let face = painted('M-9 -3.5 L-9 3.5 M9 -3.5 L9 3.5', '#171716', 5.7);
      if (glasses.id !== 'none') {
        for (const center of [-9, 9]) {
          const lens =
            glasses.id === 'round'
              ? `M${center - 7} 0 a7 7 0 1 0 14 0 a7 7 0 1 0 -14 0 Z`
              : glasses.id === 'cat-eye'
                ? `M${center - 8} -6 L${center + 8} -8 Q${center + 8} 8 ${center} 7 Q${center - 7} 7 ${center - 8} -6 Z`
                : glasses.id === 'aviator'
                  ? `M${center - 7} -5 Q${center} -9 ${center + 7} -5 Q${center + 8} 5 ${center + 1} 9 Q${center - 7} 7 ${center - 7} -5 Z`
                  : `M${center - 4.5} -6 h9 q3 0 3 3 v7 q0 3 -3 3 h-9 q-3 0 -3 -3 v-7 q0 -3 3 -3 Z`;
          face +=
            gradient(lens, ['#343A3C', '#171716'], -20, -7, 14, 9) +
            painted(`M${center - 4} -3 L${center - 1} -4`, '#80F4F0E8', 1.5);
        }
        face += painted('M-3 -1 L3 -1 M-21 -3 L-15 -1 M15 -1 L21 -3', '#171716', 2.4);
      }
      art += `<group android:translateX="${shape.face.x}" android:translateY="${shape.face.y}"><group android:scaleX="${shape.face.scale}" android:scaleY="${shape.face.scale}">${face}</group></group>`;
      const vector = `<vector xmlns:android="http://schemas.android.com/apk/res/android" xmlns:aapt="http://schemas.android.com/aapt" android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108"><group android:translateX="20" android:translateY="20" android:scaleX="0.68" android:scaleY="0.68">${art}</group></vector>\n`;
      fs.writeFileSync(path.join(destination, `res/drawable/produce_${id}.xml`), vector);
      fs.writeFileSync(
        path.join(destination, `res/mipmap-anydpi-v26/produce_${id}.xml`),
        `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android"><background android:drawable="@color/launcher_background"/><foreground android:drawable="@drawable/produce_${id}"/></adaptive-icon>\n`,
      );
      aliases.push(
        `<activity-alias android:name="app.furby.android.launcher.Produce_${id}" android:targetActivity="app.furby.android.MainActivity" android:enabled="false" android:exported="true" android:icon="@mipmap/produce_${id}" android:roundIcon="@mipmap/produce_${id}" android:label="Furby"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity-alias>`,
      );
    }
fs.writeFileSync(path.join(destination, 'aliases.xml'), aliases.join('\n') + '\n');
console.log(`Generated ${aliases.length} launcher icons with a consistent quiet face`);
