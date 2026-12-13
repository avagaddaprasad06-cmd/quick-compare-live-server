const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const app = express();
app.use(cors());

const HISTORY_FILE = path.join(__dirname, 'price-history.json');

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  } catch {}
  return {};
}

function saveHistory(data) {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

function recordPriceSnapshot(productKey, prices) {
  const validPrices = Object.values(prices).filter((p) => typeof p === 'number' && p > 0);
  if (validPrices.length === 0) return null;

  const minNow = Math.min(...validPrices);
  const history = loadHistory();
  const entry = history[productKey] || { snapshots: [] };

  entry.snapshots.push({ ts: new Date().toISOString(), minPrice: minNow, prices });
  if (entry.snapshots.length > 60) entry.snapshots = entry.snapshots.slice(-60);

  const allMins = entry.snapshots.map((s) => s.minPrice);
  const lowestEver = Math.min(...allMins);
  const highestEver = Math.max(...allMins);
  const avgPrice = Math.round(allMins.reduce((a, b) => a + b, 0) / allMins.length);

  history[productKey] = entry;
  saveHistory(history);

  return {
    lowestEver,
    highestEver,
    avgPrice,
    checksCount: entry.snapshots.length,
    isAllTimeLow: minNow <= lowestEver
  };
}

function scoreCandidate(query, title, inStock) {
  if (!inStock) return -100;
  const q = query.toLowerCase().trim();
  const t = (title || '').toLowerCase();
  const qTokens = q.split(/\s+/).filter((w) => w.length > 1 && !/^\d+(kg|g|ml|l)$/.test(w));

  let score = 10;
  for (const tok of qTokens) {
    if (t.includes(tok)) score += 25;
  }
  if (q === 'milk' && (t.includes('chocolate') || t.includes('cadbury') || t.includes('silk'))) {
    score -= 80;
  }
  return score;
}

const TRENDING_QUERIES = [
  { query: 'Amul Taaza Toned Milk 500ml', category: 'Trending Dairy' },
  { query: 'Aashirvaad Shudh Chakki Atta 5kg', category: 'Trending Staples' },
  { query: 'Fortune Sunlite Sunflower Oil 1L', category: 'Trending Essentials' },
  { query: 'Maggi 2-Minute Noodles 70g', category: 'Trending Snacks' }
];

async function scrapeBlinkit(page, query, directUrl = '') {
  const targetUrl = directUrl && directUrl.includes('blinkit.com')
    ? directUrl
    : `https://blinkit.com/s/?q=${encodeURIComponent(query)}`;
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 });
    await page.waitForTimeout(3500);
    const candidates = await page.evaluate(() => {
      const out = [];
      const seen = new Set();

      // Extract active selling price (handles split ₹ spans + ignores crossed-out MRP)
      const extractSellingPrice = (card) => {
        const activePrices = [];
        const allPrices = [];
        const nodes = card.querySelectorAll('div, span, p, s, del');
        for (const el of nodes) {
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
          const m = txt.match(/^₹\s?(\d+)$/);
          if (!m || txt.length > 10) continue;
          const val = Number(m[1]);
          if (val <= 0) continue;
          allPrices.push(val);
          const style = window.getComputedStyle(el);
          const parentStyle = el.parentElement ? window.getComputedStyle(el.parentElement) : style;
          const isStruck =
            el.tagName === 'DEL' ||
            el.tagName === 'S' ||
            style.textDecorationLine.includes('line-through') ||
            parentStyle.textDecorationLine.includes('line-through');
          if (!isStruck) activePrices.push(val);
        }
        if (activePrices.length > 0) return Math.min(...activePrices);
        if (allPrices.length > 0) return Math.min(...allPrices);
        return 0;
      };

      // Filter out discount badges ("19% OFF", "9 MINS") so actual product name is picked
      const extractCleanTitle = (text) => {
        const lines = text
          .split('\n')
          .map((l) => l.trim())
          .filter(
            (l) =>
              l &&
              !l.startsWith('₹') &&
              !/^\d+\s?%\s?OFF$/i.test(l) &&
              !/^\d+\s?MINS?$/i.test(l) &&
              !/^MRP/i.test(l) &&
              l !== 'ADD'
          );
        return { title: lines[0] || '', packText: lines[1] || '' };
      };

      const buildDirectUrl = (card, title, existingHref) => {
        if (existingHref && existingHref.includes('/prn/') && !existingHref.includes('/19-off/')) return existingHref;
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const idAttr = card.getAttribute('id') || card.getAttribute('data-product-id') || '';
        const hrefIdMatch = existingHref?.match(/\/prid\/(\d+)/);
        const img = card.querySelector('img[src]');
        const imgIdMatch = img?.src?.match(/\/(\d{5,8})[._-]/);
        const prid = /^\d+$/.test(idAttr) ? idAttr : (hrefIdMatch ? hrefIdMatch[1] : (imgIdMatch ? imgIdMatch[1] : ''));
        if (slug && prid) return `https://blinkit.com/prn/${slug}/prid/${prid}`;
        return existingHref || '';
      };

      const cards = Array.from(document.querySelectorAll('div[role="button"], div[data-test-id*="plp-product"], a[href*="/prn/"]'));
      for (const rawEl of cards) {
        const card = rawEl.closest('div[role="button"]') || rawEl;
        const text = (card.innerText || '').trim();
        if (!text.includes('₹') || text.length > 260) continue;

        const price = extractSellingPrice(card);
        if (!price) continue;

        const { title, packText } = extractCleanTitle(text);
        if (!title || seen.has(title)) continue;
        seen.add(title);

        const linkEl = card.tagName === 'A' ? card : card.querySelector('a[href]');
        const imgs = Array.from(card.querySelectorAll('img')).filter((im) => im.src && !/logo|icon|badge/i.test(im.src));

        out.push({
          title,
          packText,
          price,
          url: buildDirectUrl(card, title, linkEl ? linkEl.href : ''),
          image: imgs[0] ? imgs[0].src : '',
          inStock: !/out of stock|sold out/i.test(text)
        });
      }
      return out;
    });

    if (candidates.length === 0) return { title: '', price: 0, url: targetUrl, image: '', verified: false, note: 'No listing found' };

    const ranked = candidates
      .map((c) => ({ ...c, score: scoreCandidate(query, c.title, c.inStock) }))
      .filter((c) => c.inStock)
      .sort((a, b) => b.score - a.score);

    const best = ranked[0] || candidates[0];
    return {
      title: best.title,
      packText: best.packText,
      price: best.price,
      url: best.url || targetUrl,
      image: best.image,
      verified: true,
      note: 'Verified Selling Price'
    };
  } catch {
    return { title: '', price: 0, url: targetUrl, image: '', verified: false, note: 'Store timeout' };
  }
}

async function scrapeZepto(page, query, directUrl = '') {
  const targetUrl = directUrl && directUrl.includes('zeptonow.com')
    ? directUrl
    : `https://www.zeptonow.com/search?query=${encodeURIComponent(query)}`;
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 });
    await page.waitForTimeout(3500);
    const candidates = await page.evaluate(() => {
      const out = [];
      const seen = new Set();
      const links = Array.from(document.querySelectorAll('a[href*="/pn/"], a[data-testid*="product"]'));
      for (const a of links) {
        const text = (a.innerText || '').trim();
        const priceMatches = Array.from(text.matchAll(/₹\s?(\d+)/g)).map((m) => Number(m[1])).filter((n) => n > 0);
        if (priceMatches.length === 0) continue;
        const price = Math.min(...priceMatches);
        const lines = text
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('₹') && l !== 'ADD' && !/OFF$/i.test(l));
        const title = lines[0] || '';
        if (!title || seen.has(title)) continue;
        seen.add(title);
        const imgs = Array.from(a.querySelectorAll('img')).filter((im) => im.src && !/logo|icon|badge/i.test(im.src));
        out.push({
          title,
          packText: lines[1] || '',
          price,
          url: a.href,
          image: imgs[0] ? imgs[0].src : '',
          inStock: !/out of stock|sold out|notify me/i.test(text)
        });
      }
      return out;
    });

    if (candidates.length === 0) return { title: '', price: 0, url: targetUrl, image: '', verified: false, note: 'No listing found' };

    const ranked = candidates
      .map((c) => ({ ...c, score: scoreCandidate(query, c.title, c.inStock) }))
      .filter((c) => c.inStock)
      .sort((a, b) => b.score - a.score);

    const best = ranked[0] || candidates[0];
    return {
      title: best.title,
      packText: best.packText,
      price: best.price,
      url: best.url || targetUrl,
      image: best.image,
      verified: true,
      note: 'Verified Selling Price'
    };
  } catch {
    return { title: '', price: 0, url: targetUrl, image: '', verified: false, note: 'Store timeout' };
  }
}

async function scrapeDistacart(page, query, directUrl = '') {
  const targetUrl = directUrl && directUrl.includes('distacart.com')
    ? directUrl
    : `https://www.distacart.com/search?q=${encodeURIComponent(query)}`;
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 });
    await page.waitForTimeout(3500);
    return await page.evaluate(() => {
      const prodLinks = Array.from(document.querySelectorAll('a[href*="/products/"]'));
      for (const prodLink of prodLinks) {
        const card = prodLink.closest('li, article, div[class*="product"], div[class*="card"]') || prodLink.parentElement?.parentElement || prodLink;
        const text = (card.innerText || '').trim();
        const outOfStock = /sold out|out of stock/i.test(text);
        const inrMatch = text.match(/₹\s?([\d,]+)/);
        const usdMatch = text.match(/\$\s?([\d.]+)/);
        let price = 0;
        if (inrMatch) price = Math.round(Number(inrMatch[1].replace(/,/g, '')));
        else if (usdMatch) price = Math.round(Number(usdMatch[1]) * 85);

        const imgs = Array.from(card.querySelectorAll('img')).filter(
          (im) => im.src && !/logo|icon|svg/i.test(im.src) && (im.naturalWidth >= 80 || im.width >= 80)
        );
        const title = (prodLink.innerText || '').trim().split('\n')[0];
        if (title && price > 0) {
          return {
            title,
            packText: '',
            price: outOfStock ? 0 : price,
            url: prodLink.href,
            image: imgs[0] ? imgs[0].src : '',
            verified: !outOfStock,
            note: outOfStock ? 'Sold Out filtered' : 'Verified Selling Price'
          };
        }
      }
      return { title: '', price: 0, url: targetUrl, image: '', verified: false, note: 'No listing found' };
    });
  } catch {
    return { title: '', price: 0, url: targetUrl, image: '', verified: false, note: 'Store timeout' };
  }
}

function parseUrlToQuery(rawInput) {
  if (!/^https?:\/\//i.test(rawInput)) return { query: rawInput, directUrl: '' };
  try {
    const u = new URL(rawInput);
    const slug = u.pathname
      .split('/')
      .filter((seg) => seg && !['prn', 'prid', 'pn', 'pvid', 'products', 'dp', 'p'].includes(seg.toLowerCase()))
      .sort((a, b) => b.length - a.length)[0] || '';
    const cleanQuery = slug.replace(/[-_]+/g, ' ').replace(/\b\d{6,}\b/g, '').trim() || rawInput;
    return { query: cleanQuery, directUrl: rawInput };
  } catch {
    return { query: rawInput, directUrl: '' };
  }
}

async function scrapeProduct(context, rawInput, pincode, category = 'Verified Live Scrape') {
  const { query, directUrl } = parseUrlToQuery(rawInput);
  const [p1, p2, p3] = await Promise.all([
    context.newPage(),
    context.newPage(),
    context.newPage()
  ]);

  try {
    const [blinkit, zepto, distacart] = await Promise.all([
      scrapeBlinkit(p1, query, directUrl),
      scrapeZepto(p2, query, directUrl),
      scrapeDistacart(p3, query, directUrl)
    ]);

    const prices = {};
    const storeNotes = {};
    if (blinkit.price > 0) { prices.Blinkit = blinkit.price; storeNotes.Blinkit = blinkit.note; }
    if (zepto.price > 0) { prices.Zepto = zepto.price; storeNotes.Zepto = zepto.note; }
    if (distacart.price > 0) { prices.Distacart = distacart.price; storeNotes.Distacart = distacart.note; }

    const matchedName = blinkit.title || zepto.title || distacart.title || query;
    const matchedPack = blinkit.packText || zepto.packText || `Verified Match • PIN ${pincode}`;
    const productKey = matchedName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const historyStats = recordPriceSnapshot(productKey, prices);

    return {
      id: 'verified-' + productKey,
      mode: 'groceries',
      name: matchedName,
      pack: matchedPack,
      category,
      image: blinkit.image || zepto.image || distacart.image || '',
      fallbackEmoji: '📦',
      verifiedAt: new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
      storeNotes,
      historyStats,
      prices,
      links: {
        Instamart: `https://www.swiggy.com/instamart/search?query=${encodeURIComponent(matchedName)}`,
        Blinkit: blinkit.url || `https://blinkit.com/s/?q=${encodeURIComponent(query)}`,
        Zepto: zepto.url || `https://www.zeptonow.com/search?query=${encodeURIComponent(query)}`,
        BigBasket: `https://www.bigbasket.com/ps/?q=${encodeURIComponent(matchedName)}`,
        JioMart: `https://www.jiomart.com/search/${encodeURIComponent(matchedName)}`,
        Distacart: distacart.url || `https://www.distacart.com/search?q=${encodeURIComponent(query)}`
      }
    };
  } finally {
    await Promise.all([p1.close(), p2.close(), p3.close()]);
  }
}

app.get('/api/live', async (req, res) => {
  const query = (req.query.q || '').trim();
  const pincode = (req.query.pincode || '530045').trim();
  if (!query) return res.status(400).json({ error: 'Missing query or product link' });

  console.log(`[Self-Verified Scrape] Checking "${query}" for PIN ${pincode}...`);
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      geolocation: { latitude: 17.781, longitude: 83.377 },
      permissions: ['geolocation']
    });
    const item = await scrapeProduct(context, query, pincode);
    res.json(item);
  } finally {
    await browser.close();
  }
});

app.get('/api/trending', async (req, res) => {
  const pincode = (req.query.pincode || '530045').trim();
  console.log(`[Trending Verified Scrape] Verifying trending products for PIN ${pincode}...`);
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      geolocation: { latitude: 17.781, longitude: 83.377 },
      permissions: ['geolocation']
    });
    const results = [];
    for (const t of TRENDING_QUERIES) {
      const scraped = await scrapeProduct(context, t.query, pincode, t.category);
      if (Object.keys(scraped.prices).length > 0) results.push(scraped);
    }
    res.json({ items: results });
  } finally {
    await browser.close();
  }
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, '0.0.0.0', () => {
  console.log('QuickCompare Selling-Price Engine running on http://localhost:4000');
});