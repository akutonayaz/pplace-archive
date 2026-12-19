// ============================================================================
// archive.js — günlük canvas arşivi (GitHub Actions'ta çalışır)
// ----------------------------------------------------------------------------
// Üretir:
//   png/YYYY-MM-DD.png        günün sonundaki tam harita (8192x8192)
//   log/YYYY-MM-DD.bin.gz     o günün tüm piksel olayları (SADECE ts,x,y,renk)
//   index.json                gün listesi
//
// Log kaydı 9 byte (little-endian):
//   uint32 saniye (günün başından) | uint16 x | uint16 y | uint8 renk
//   renk: 0 = silme (erase), 1..32 = color2..color33
// uid / ip / isp / isim HİÇBİR YERE yazılmaz.
//
// Gerekli env:
//   FIREBASE_SERVICE_ACCOUNT  service account JSON (secret)
//   FIREBASE_DB_URL           https://pplace1-default-rtdb.europe-west1.firebasedatabase.app
//   BG_URL veya BG_PATH       pplaceMap.png'nin adresi / yolu
// İsteğe bağlı: DAY=YYYY-MM-DD (varsayılan: dün, UTC), OUT_DIR, PNG_KEEP_DAYS
// ============================================================================
const admin = require('firebase-admin');
const sharp = require('sharp');
const fs    = require('fs');
const path  = require('path');
const zlib  = require('zlib');

const MAP      = 4096;
const TILES    = 16 * 16;
const DAY_MS   = 86400000;
const OUT      = process.env.OUT_DIR || '.';
const PNG_KEEP_DAYS = parseInt(process.env.PNG_KEEP_DAYS || '30', 10);

const COLORS = {
    color2:[109,0,26],    color3:[190,0,57],    color4:[255,69,0],    color5:[255,168,0],
    color6:[255,214,53],  color7:[255,248,184], color8:[0,163,104],   color9:[0,204,120],
    color10:[126,237,86], color11:[0,117,111],  color12:[0,158,170],  color13:[0,204,192],
    color14:[36,80,164],  color15:[54,144,234], color16:[81,233,244], color17:[73,58,193],
    color18:[106,92,255], color19:[148,179,255],color20:[129,30,159], color21:[180,74,192],
    color22:[228,171,255],color23:[222,16,127], color24:[255,56,129], color25:[255,153,170],
    color26:[109,72,47],  color27:[156,105,38], color28:[255,180,112],color29:[0,0,0],
    color30:[81,82,82],   color31:[137,141,144],color32:[212,215,217],color33:[255,255,255]
};
const PAL = {};
Object.keys(COLORS).forEach(k => { PAL[k] = parseInt(k.slice(5), 10) - 1; }); // color2 -> 1

admin.initializeApp({
    credential:  admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    databaseURL: process.env.FIREBASE_DB_URL
});
const db = admin.database();

function pickDay() {
    if (process.env.DAY && /^\d{4}-\d{2}-\d{2}$/.test(process.env.DAY)) return process.env.DAY;
    return new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
}

// ---- Olay logu -------------------------------------------------------------
async function exportLog(dayStart) {
    const parts = [];
    let total = 0;
    for (let h = 0; h < 24; h++) {            // saatlik parçalar: bellek şişmesin
        const a = dayStart + h * 3600000;
        const b = a + 3600000 - 1;
        const snap = await db.ref('tiles_log').orderByChild('ts').startAt(a).endAt(b).once('value');
        const rows = [];
        snap.forEach(c => {
            const v = c.val();
            if (!v || !Number.isInteger(v.x) || !Number.isInteger(v.y)) return;
            if (v.x < 0 || v.x >= MAP || v.y < 0 || v.y >= MAP || typeof v.ts !== 'number') return;
            let ci = 0;
            if (!v.erase) { ci = PAL[v.color]; if (!ci) return; }
            rows.push([v.ts, v.x, v.y, ci]);
        });
        rows.sort((p, q) => p[0] - q[0]);
        const buf = Buffer.alloc(rows.length * 9);
        rows.forEach((r, i) => {
            const o = i * 9;
            buf.writeUInt32LE(Math.max(0, Math.floor((r[0] - dayStart) / 1000)), o);
            buf.writeUInt16LE(r[1], o + 4);
            buf.writeUInt16LE(r[2], o + 6);
            buf.writeUInt8(r[3], o + 8);
        });
        parts.push(buf);
        total += rows.length;
    }
    return { gz: zlib.gzipSync(Buffer.concat(parts), { level: 9 }), count: total };
}

// ---- Tam harita PNG ---------------------------------------------------------
async function loadBg() {
    if (process.env.BG_PATH) return fs.readFileSync(process.env.BG_PATH);
    if (process.env.BG_URL) {
        const r = await fetch(process.env.BG_URL);
        if (!r.ok) throw new Error('BG_URL HTTP ' + r.status);
        return Buffer.from(await r.arrayBuffer());
    }
    throw new Error('BG_URL veya BG_PATH gerekli');
}

async function renderSnapshot(file) {
    const raw = await sharp(await loadBg())
        .resize(MAP, MAP, { fit: 'fill', kernel: 'nearest' })
        .ensureAlpha().raw().toBuffer();

    let next = 0;
    async function worker() {
        while (next < TILES) {
            const t = next++;
            const snap = await db.ref('tiles/' + t).once('value');
            snap.forEach(c => {
                const v = c.val();
                if (!v || !PAL[v.color] || !Number.isInteger(v.x) || !Number.isInteger(v.y)) return;
                if (v.x < 0 || v.x >= MAP || v.y < 0 || v.y >= MAP) return;
                const col = COLORS[v.color];
                const o = (v.y * MAP + v.x) * 4;
                raw[o] = col[0]; raw[o + 1] = col[1]; raw[o + 2] = col[2]; raw[o + 3] = 255;
            });
        }
    }
    await Promise.all(Array.from({ length: 16 }, worker));

    await sharp(raw, { raw: { width: MAP, height: MAP, channels: 4 } })
        .png({ compressionLevel: 9 }).toFile(file);
}

// ---- index.json + eski PNG'leri seyrekleştirme ----------------------------------
function updateIndex(day, count, hasPng) {
    const f = path.join(OUT, 'index.json');
    let idx = { days: [] };
    try { idx = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    idx.days = (idx.days || []).filter(d => d.date !== day);
    idx.days.push({ date: day, events: count, png: hasPng });
    idx.days.sort((a, b) => (a.date < b.date ? -1 : 1));

    // PNG_KEEP_DAYS'ten eski günlerin PNG'si silinir (her ayın 1'i kalır).
    // Log dosyaları (küçük) kalır; timelapse eski snapshot + log ile hesaplanır.
    const now = Date.now();
    idx.days.forEach(d => {
        if (!d.png) return;
        const age = (now - Date.parse(d.date + 'T00:00:00Z')) / DAY_MS;
        if (age > PNG_KEEP_DAYS && d.date.slice(8) !== '01') {
            try { fs.unlinkSync(path.join(OUT, 'png', d.date + '.png')); } catch (e) {}
            d.png = false;
        }
    });

    idx.updated = now;
    fs.writeFileSync(f, JSON.stringify(idx));
}

(async function main() {
    const day      = pickDay();
    const dayStart = Date.parse(day + 'T00:00:00Z');
    fs.mkdirSync(path.join(OUT, 'png'), { recursive: true });
    fs.mkdirSync(path.join(OUT, 'log'), { recursive: true });

    console.log('Gün:', day);
    const { gz, count } = await exportLog(dayStart);
    fs.writeFileSync(path.join(OUT, 'log', day + '.bin.gz'), gz);
    console.log('Log:', count, 'olay,', (gz.length / 1024).toFixed(0), 'KB');

    // Snapshot "şu anın" durumudur; sadece gün bittikten hemen sonra anlamlı.
    const fresh = Date.now() - (dayStart + DAY_MS) < 6 * 3600000;
    let hasPng = false;
    if (fresh) {
        await renderSnapshot(path.join(OUT, 'png', day + '.png'));
        hasPng = true;
        console.log('PNG yazıldı.');
    } else {
        console.log('Geçmiş gün: PNG atlandı (yalnızca log yazıldı).');
    }

    updateIndex(day, count, hasPng);
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
