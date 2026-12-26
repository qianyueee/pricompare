'use strict';
// ---------------------------------------------------------------- 做报关单据
// 展开一个 PO →「做报关单」（或顶上「报关单」里选 PO）→ 补发货数据 → 存草稿 / 导出 Excel / 打印（存 PDF），一次出报关单、发票、装箱单、合同四张。
// 零件和数量从 PO 带，材质按 P/N 从报价主表查，同材质并成一项；查不到的空着让人填，不猜（规矩见 customs.py）。
// 数量、金额、重量、大写都由服务器在保存时重新算；导出和打印用的是存好的那一票。
// 用 app.js 里的 state、$、esc、postJSON、store、NAME_KEY、load、showDialog、toast，purchase.js 里的 purNum、cents、postAsset。

const CUS_SIGN = 'buyer-sign';
const CUS_MAX_PNS = 6; // 跟 customs.py 的 MAX_PNS 一样

const cusCfg = () => state.meta.customs || {};
const cusClass = (key) => (cusCfg().classes || []).find((c) => c.key === key) || null;
const cusDest = (name) => (cusCfg().destinations || []).find((d) => d.name === String(name || '').trim()) || null;
const cusExporter = (key) => (cusCfg().exporters || []).find((e) => e.key === key) || {};
const cusText = (v) => (v === null || v === undefined ? '' : String(v));

function cusMsg(text, cls) {
  const el = $('cus-msg');
  el.textContent = text;
  el.className = `inv-msg ${cls || ''}`;
}

function fmtUsd(v) {
  const n = purNum(v);
  return Number.isFinite(n) ? `US$${(cents(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
}

// 去掉浮点尾巴，最多 5 位小数
const cusRound = (n, d = 5) => Number(n.toFixed(d));

function addMonths(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0));
  return `${last.getUTCFullYear()}-${String(last.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last.getUTCDate())).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- 一项商品

function cusPns(line) {
  return [...new Set(line.parts.map((p) => String(p.pn || '').trim()).filter(Boolean))];
}

// 申报要素，跟 customs.py 的 compose_elements 一样
function cusElements(line) {
  const c = cusClass(line.cls);
  if (!c) return '';
  const pns = cusPns(line);
  const vals = {
    made: c.made,
    piece: c.word && line.name.startsWith(c.word) ? line.name.slice(c.word.length) : line.name,
    process: line.process,
    pns: pns.length <= CUS_MAX_PNS ? pns.join('、') : `${pns.slice(0, CUS_MAX_PNS).join('、')} 等${pns.length}款`,
  };
  const segs = c.elements
    .split('|')
    .filter((s) => pns.length || !s.includes('{pns}'))
    .map((s) => s.replace(/\{(made|piece|process|pns)\}/g, (_, k) => vals[k]));
  if (line.size.trim()) segs.push(`规格：${line.size.trim()}`);
  if (line.strength.trim()) segs.push(`抗拉强度：${line.strength.trim()}`);
  return segs.join('|');
}

function cusQty(line) {
  return cusRound(line.parts.reduce((s, p) => s + (purNum(p.qty) || 0), 0));
}

// 只填了单价就算总价，只填了总价（amountTyped）就倒算 4 位小数的单价
function cusRecalc(line) {
  const q = cusQty(line);
  if (line.amountTyped) {
    const a = purNum(line.amount);
    line.price = q > 0 && Number.isFinite(a) ? String(cusRound(a / q, 4)) : '';
  } else {
    const p = purNum(line.price);
    line.amount = q > 0 && Number.isFinite(p) ? (cents(q * p) / 100).toFixed(2) : '';
  }
  if (line.elements_auto) line.elements = cusElements(line);
}

function cusLineIn(l) {
  const line = {
    cls: l.cls || '', hs: l.hs || '', name: l.name || '', unit: l.unit || '件', price: cusText(l.price), amount: cusText(l.amount), net: cusText(l.net),
    process: l.process || '', size: l.size || '', strength: l.strength || '', elements: l.elements || '', elements_auto: l.elements_auto !== false,
    parts: (l.parts || []).map((p) => ({ ...p, qty: cusText(p.qty) })),
  };
  const q = cusQty(line);
  line.amountTyped = line.price !== '' && line.amount !== '' && cents(q * purNum(line.price)) !== cents(purNum(line.amount));
  if (!line.amountTyped) cusRecalc(line);
  return line;
}

// ---------------------------------------------------------------- 打开、加减 PO

async function cusFetch(url) {
  const r = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
  const doc = await r.json().catch(() => ({}));
  if (r.status === 401) location.href = '/login';
  if (!r.ok) throw new Error(doc.error || `HTTP ${r.status}`);
  return doc;
}

const cusDraftUrl = (keys) => `/api/customs/draft?${keys.map((k) => `key=${encodeURIComponent(k)}`).join('&')}`;

function showCustoms(d, saved) {
  state.cus = {
    ...d,
    cartons: cusText(d.cartons),
    gross: cusText(d.gross),
    lines: d.lines.map(cusLineIn),
    // 手改过的抬头，换目的国、加 PO 时不再自动改；打开存过的一票时全算改过
    touched: new Set(saved ? ['contract_no', 'contract_date', 'invoice_no', 'remark', 'ship_by', 'confirm'] : []),
    dirty: !saved,
  };
  document.body.classList.add('customing');
  $('cus-view').hidden = false;
  $('cus-by').value = state.me;
  $('toast').hidden = true;
  renderCustoms();
  window.scrollTo(0, 0);
}

async function openCustoms(keys) {
  if (state.picking || state.cus) return;
  try {
    showCustoms((await cusFetch(cusDraftUrl(keys))).doc, false);
    const unknown = state.cus.lines.filter((l) => !l.cls).length;
    cusMsg(unknown ? `有 ${unknown} 项在报价主表里认不出材质，请自己选。红框是还没填的。` : '红框是还没填的，填完就能导出；没填完也可以先存草稿。');
  } catch (e) {
    toast(`打不开报关单：${e.message || e}`);
  }
}

async function openCustomsDoc(id) {
  if (state.picking || state.cus) return;
  try {
    showCustoms((await cusFetch(`/api/customs/doc?id=${encodeURIComponent(id)}`)).doc, true);
    cusMsg(`${id}：${state.cus.saved_by || ''} ${fmtDateTime(state.cus.saved_at)} 存的`);
  } catch (e) {
    toast(`打不开报关单：${e.message || e}`);
  }
}

function closeCustoms() {
  if (state.cus.dirty && !confirm('有还没保存的内容，不要了吗？')) return;
  state.cus = null;
  document.body.classList.remove('customing');
  $('cus-view').hidden = true;
  render();
}

function findOrders(text) {
  const t = String(text || '').trim().toLowerCase().replace(/^po[\s-]*/, '');
  if (!t) return [];
  const exact = state.orders.filter((o) => rowKey(o).toLowerCase() === t || `${o.po}（${o.supplier || ''}）`.toLowerCase() === t);
  return exact.length ? exact : state.orders.filter((o) => String(o.po).toLowerCase() === t);
}

function pickOrder(text, msg) {
  const hit = findOrders(text);
  if (hit.length === 1) return rowKey(hit[0]);
  msg(hit.length ? `有 ${hit.length} 个 ${hit[0].po}，请在下拉里选是哪一家的` : '找不到这个 PO', 'bad');
  return '';
}

async function addCusPo(text) {
  const c = state.cus;
  const key = pickOrder(text, cusMsg);
  if (!key) return;
  if (c.orders.some((o) => o.key === key)) {
    cusMsg('这个 PO 已经在里面了', 'bad');
    return;
  }
  try {
    const d = (await cusFetch(cusDraftUrl([...c.orders.map((o) => o.key), key]))).doc;
    const grown = [];
    d.lines.forEach((l) => {
      const parts = l.parts.filter((p) => p.key === key);
      if (!parts.length) return;
      const i = l.cls ? c.lines.findIndex((x) => x.cls === l.cls && (x.process === l.process || !l.process)) : -1;
      if (i < 0) c.lines.push(cusLineIn({ ...l, name: '', parts }));
      else {
        c.lines[i].parts.push(...parts.map((p) => ({ ...p, qty: cusText(p.qty) })));
        if (c.lines[i].price || c.lines[i].net) grown.push(i + 1);
        cusRecalc(c.lines[i]);
      }
    });
    c.orders = d.orders;
    c.choices = d.choices;
    if (!c.dest && d.dest) c.dest = d.dest;
    else if (c.dest && d.dest !== c.dest) grown.push('dest');
    cusHeadDefaults();
    c.dirty = true;
    renderCustoms();
    const lines = grown.filter((x) => x !== 'dest');
    cusMsg(
      [lines.length ? `第 ${lines.join('、')} 项多了零件，单价和净重请再核对` : '', grown.includes('dest') ? `新加的 PO 按 Next Step 看不是发${c.dest}，请核对目的国` : '']
        .filter(Boolean)
        .join('；') || '已加上',
      grown.length ? 'bad' : 'good',
    );
  } catch (e) {
    cusMsg(`没加上：${e.message || e}`, 'bad');
  }
}

async function dropCusPo(key) {
  const c = state.cus;
  if (c.orders.length === 1) {
    cusMsg('至少要留一个 PO', 'bad');
    return;
  }
  const o = c.orders.find((x) => x.key === key);
  if (!confirm(`去掉 ${o.po}（${o.supplier}）和它的零件吗？`)) return;
  try {
    const d = (await cusFetch(cusDraftUrl(c.orders.filter((x) => x.key !== key).map((x) => x.key)))).doc;
    c.lines.forEach((l) => (l.parts = l.parts.filter((p) => p.key !== key)));
    c.lines = c.lines.filter((l) => l.parts.length);
    if (!c.lines.length) c.lines = d.lines.map(cusLineIn);
    c.lines.forEach(cusRecalc);
    c.orders = d.orders;
    c.choices = d.choices;
    cusHeadDefaults();
    c.dirty = true;
    renderCustoms();
    cusMsg('已去掉；数量变了的项，单价和净重请再核对');
  } catch (e) {
    cusMsg(`没去掉：${e.message || e}`, 'bad');
  }
}

// 换目的国、加减 PO 后，没手改过的抬头跟着变：合同协议号用我们的 PO 还是客户的 PO、优惠关税那句……
function cusHeadDefaults() {
  const c = state.cus;
  const rule = cusDest(c.dest);
  const set = (k, v) => {
    if (!c.touched.has(k)) c[k] = v;
  };
  const head = (rule && (c.choices || {})[rule.contract]) || { contract_no: '', contract_date: '', invoice_no: '' };
  ['contract_no', 'contract_date', 'invoice_no'].forEach((k) => set(k, head[k]));
  set('remark', rule && rule.pref ? cusCfg().remark.replace('{pref}', rule.pref) : '');
  set('confirm', !!(rule && rule.confirm));
}

// ---------------------------------------------------------------- 编辑页

const cusNeed = (v) => (cusText(v).trim() ? '' : ' need');

function cusField(label, inner, cls) {
  return `<label class="cus-f ${cls || ''}"><span>${label}</span>${inner}</label>`;
}

function cusInput(id, value, extra, req) {
  return `<input id="cus-${id}" data-h="${id}" value="${esc(value)}" ${extra || ''} class="${req ? `req${cusNeed(value)}` : ''}"${req ? ' data-req="1"' : ''} />`;
}

function cusPicks(field, list) {
  const cur = cusText(state.cus[field]);
  const btns = list
    .filter(([v]) => v && v !== cur)
    .slice(0, 6)
    .map(([v, t]) => `<button type="button" class="btn-link" data-act="cus-pick" data-f="${field}" data-v="${esc(v)}">${esc(t || v)}</button>`);
  return btns.length ? `<span class="cus-picks">可选 ${btns.join(' ')}</span>` : '';
}

function cusHeadHtml() {
  const c = state.cus;
  const cfg = cusCfg();
  const ch = c.choices || {};
  const opts = (list) => list.map((x) => `<option value="${esc(x)}"></option>`).join('');
  const exps = (cfg.exporters || []).map((e) => `<option value="${esc(e.key)}"${e.key === c.exporter ? ' selected' : ''}>${esc(e.name || '（抬头还没设）')}</option>`).join('');
  const chips = c.orders
    .map((o) => `<span class="cus-chip">${esc(o.po)} <span class="muted">${esc(o.supplier)}</span><button type="button" class="btn-link" data-act="cus-po-drop" data-key="${esc(o.key)}" title="去掉这个 PO" aria-label="去掉 ${esc(o.po)}">×</button></span>`)
    .join('');
  return `<div class="cus-pos"><b>这票的 PO</b>${chips}
      <span class="cus-addpo"><input id="cus-po" list="cus-po-list" placeholder="再加一个 PO" autocomplete="off" aria-label="再加一个 PO" /><button type="button" class="btn" data-act="cus-po-add">加上</button></span></div>
    <div class="cus-grid">
      ${cusField('境内发货人', `<select id="cus-exporter" data-h="exporter">${exps}</select>`, 'w2')}
      ${cusField('申报日期', cusInput('declare_date', c.declare_date, 'type="date"', true))}
      ${cusField('提运单号', cusInput('awb', c.awb, 'maxlength="40" placeholder="还没有可以先空着"'))}
      ${cusField('运抵国 / 指运港', cusInput('dest', c.dest, 'list="cus-dests" maxlength="20"', true))}
      ${cusField('贸易国', cusInput('trade', c.trade, 'maxlength="20"', true))}
      ${cusField('包装类型', cusInput('pack', c.pack, 'list="cus-packs" maxlength="20"', true))}
      <span class="cus-2">${cusField('件数（箱）', cusInput('cartons', c.cartons, 'inputmode="numeric"', true))}${cusField('总毛重 kg', cusInput('gross', c.gross, 'inputmode="decimal"', true))}</span>
      ${cusField('合同协议号', cusInput('contract_no', c.contract_no, 'maxlength="80"', true) + cusPicks('contract_no', (ch.contracts || []).map((x) => [x])))}
      ${cusField('合同日期', cusInput('contract_date', c.contract_date, 'type="date"', true) + cusPicks('contract_date', (ch.dates || []).map((x) => [x.date, `${x.po} 下单 ${x.date}`])))}
      ${cusField('发票编号', cusInput('invoice_no', c.invoice_no, 'maxlength="40"', true) + cusPicks('invoice_no', (ch.invoices || []).map((x) => [x])))}
      ${cusField('合同装运期（之前）', cusInput('ship_by', c.ship_by, 'type="date"', true))}
      ${cusField('标记唛码及备注', cusInput('remark', c.remark, 'maxlength="120"', true), 'w3')}
      <label class="cus-ck"><input type="checkbox" id="cus-confirm"${c.confirm ? ' checked' : ''} /> 加「特殊关系确认」那一行</label>
    </div>
    <datalist id="cus-dests">${opts((cfg.destinations || []).map((d) => d.name))}</datalist>
    <datalist id="cus-packs">${opts(cfg.packs || [])}</datalist>
    <datalist id="cus-procs">${opts(cfg.processes || [])}</datalist>`;
}

function cusPartNote(p) {
  if (p.mixed) return `<span class="need-text">主表里几次写的材质不一样，最近是：${esc(p.material)}</span>`;
  if (!p.material) return '<span class="muted">主表里没有</span>';
  return `${esc(p.material)}<div class="muted">${p.process ? esc(p.process) : '工艺没写'}</div>`;
}

function cusHist(p) {
  const h = p.hist;
  if (!h) return '';
  const bits = [h.name, h.price ? `US$${h.price}` : '', h.net_each ? `${h.net_each} kg/件` : ''].filter(Boolean).join('，');
  return `<div class="muted">上次申报：${esc(bits)}（${esc([fmtDay(h.date), h.ref].filter(Boolean).join(' '))}）</div>`;
}

// 只有一种零件、以前申报过的，单价可以点一下带进来；净重要每种零件都有才行
function cusHints(l) {
  const pns = cusPns(l);
  const one = pns.length === 1 ? (l.parts[0].hist || {}) : {};
  const price = one.price && String(one.price) !== l.price ? `<button type="button" class="btn-link" data-act="cus-use" data-f="price" data-v="${esc(one.price)}">用上次的 ${esc(one.price)}</button>` : '';
  const each = l.parts.every((p) => p.hist && p.hist.net_each) ? cusRound(l.parts.reduce((s, p) => s + (purNum(p.qty) || 0) * p.hist.net_each, 0), 4) : 0;
  const net = each && String(each) !== l.net ? `<button type="button" class="btn-link" data-act="cus-use" data-f="net" data-v="${each}" title="按上次每件的净重 × 这次的数量">按上次算 ${each}</button>` : '';
  const sizes = [...new Set(l.parts.map((p) => p.size).filter(Boolean))];
  const size = pns.length === 1 && sizes.length === 1 && !l.size ? `<button type="button" class="btn-link" data-act="cus-use" data-f="size" data-v="${esc(sizes[0])}">主表 ${esc(sizes[0])}</button>` : '';
  const c = cusClass(l.cls);
  const strong = c && c.strength && !l.strength ? `<button type="button" class="btn-link" data-act="cus-use" data-f="strength" data-v="${esc(c.strength)}">模版 ${esc(c.strength)}</button>` : '';
  return { price, net, size, strong };
}

function cusLineHtml(l, i) {
  const cfg = cusCfg();
  const h = cusHints(l);
  const classes = [`<option value=""${l.cls ? '' : ' selected'}>请选</option>`, ...(cfg.classes || []).map((c) => `<option value="${esc(c.key)}"${c.key === l.cls ? ' selected' : ''}>${esc(c.word)}</option>`)].join('');
  const units = [...new Set([...(cfg.units || []), l.unit])].map((u) => `<option${u === l.unit ? ' selected' : ''}>${esc(u)}</option>`).join('');
  const inp = (f, extra, req) => `<input data-f="${f}" value="${esc(l[f])}" ${extra || ''} class="${req ? `req${cusNeed(l[f])}` : ''}"${req ? ' data-req="1"' : ''} />`;
  const word = (cusClass(l.cls) || {}).word || '';
  const names = (cfg.pieces || []).map((p) => `<option value="${esc(word + p)}"></option>`).join('');
  const others = state.cus.lines.map((x, j) => (j === i ? '' : `<option value="${j}">第 ${j + 1} 项</option>`)).join('');
  const parts = l.parts
    .map(
      (p, j) => `<tr data-j="${j}"><td>${esc(p.po)}</td><td class="nowrap">${esc(p.pn)}${p.rev ? ` <span class="muted">${esc(p.rev)}</span>` : ''}</td>
      <td>${esc(p.desc)}${cusHist(p)}</td><td>${cusPartNote(p)}</td>
      <td class="q"><input data-p="qty" inputmode="decimal" value="${esc(p.qty)}" class="num req${cusNeed(p.qty)}" data-req="1" aria-label="${esc(p.pn)} 这票发的数量" /></td>
      <td class="nowrap">${others || l.parts.length > 1 ? `<select data-act="cus-move" aria-label="把 ${esc(p.pn)} 挪到"><option value="">挪到…</option>${others}${l.parts.length > 1 ? '<option value="new">单独一项</option>' : ''}</select>` : ''}
        <button type="button" class="btn-link" data-act="cus-part-drop" title="这票不发这个零件">不发</button></td></tr>`,
    )
    .join('');
  return `<section class="cus-item" data-i="${i}">
    <div class="cus-row">
      <b class="cus-no">${String(i + 1).padStart(2, '0')}</b>
      ${cusField('材质', `<select data-f="cls" class="req${cusNeed(l.cls)}">${classes}</select>`, 'f-cls')}
      ${cusField('商品编号', inp('hs', 'maxlength="16" inputmode="numeric"', true), 'f-hs')}
      ${cusField('商品名称', inp('name', `maxlength="40" list="cus-names-${i}" placeholder="${esc(word || '材质')}＋部件"`, true), 'f-name')}
      ${cusField('数量', `<output data-out="qty"></output>`, 'f-qty')}
      ${cusField('单位', `<select data-f="unit">${units}</select>`, 'f-unit')}
      ${cusField('单价 USD', inp('price', 'inputmode="decimal"', true) + h.price, 'f-num')}
      ${cusField('总价 USD', inp('amount', 'inputmode="decimal"', true), 'f-num')}
      ${cusField('净重 kg', inp('net', 'inputmode="decimal"', true) + h.net, 'f-num')}
    </div>
    <datalist id="cus-names-${i}">${names}</datalist>
    <div class="cus-row">
      ${cusField(`申报要素（自动拼的，可以直接改） <button type="button" class="btn-link" data-act="cus-auto"${l.elements_auto ? ' hidden' : ''}>改回自动</button>`, `<textarea data-f="elements" rows="2" class="req${cusNeed(l.elements)}" data-req="1">${esc(l.elements)}</textarea>`, 'f-el')}
      ${cusField('加工方式', inp('process', 'maxlength="20" list="cus-procs"', true), 'f-num')}
      ${cusField('规格（可不填）', inp('size', 'maxlength="80"') + h.size, 'f-size')}
      ${cusField('抗拉强度（可不填）', inp('strength', 'maxlength="20"') + h.strong, 'f-num')}
    </div>
    <div class="cus-parts-wrap"><table class="cus-parts"><thead><tr><th>PO</th><th>零件</th><th>描述</th><th>材质、工艺（报价主表）</th><th>这票发几件</th><th></th></tr></thead><tbody>${parts}</tbody></table></div>
  </section>`;
}

function cusFootHtml() {
  const c = state.cus;
  const e = cusExporter(c.exporter);
  const a = cusCfg().assets || {};
  const one = (field, kind, label) => {
    if (!kind) return '';
    const has = !!a[kind];
    return `<span class="cus-asset"><label class="cus-ck"><input type="checkbox" id="cus-${field}"${has && c[field] !== false ? ' checked' : ''}${has ? '' : ' disabled'} /> ${esc(label)}</label>
      ${has ? '' : '<span class="need-text">还没有图片</span>'}<button type="button" class="btn-link" data-act="cus-up" data-kind="${esc(kind)}">${has ? '换图' : '上传'}</button></span>`;
  };
  return `<div class="cus-assets">${one('seal', e.seal, `盖${e.short || '发货人'}公章（四张都盖）`)}${one('buyer_sign', CUS_SIGN, '合同上放买方签名')}
      <input type="file" id="cus-file" accept="image/png,image/jpeg" hidden /></div>
    <p class="muted inv-help">申报单价要自己填，这里不会拿 PO 上的价来用；单价最多 4 位小数，除不尽时直接填总价，单价会倒算出来。总毛重按净重分到装箱单每一项。同材质的零件并成一项报，要分开就用「挪到…」。</p>`;
}

// 整页重画，光标留在原来那一格
function renderCustoms() {
  const c = state.cus;
  const a = document.activeElement;
  const item = a && a.closest('.cus-item');
  const at = !a || !a.closest('#cus-sheet') ? '' : a.id ? `#${a.id}` : item && a.dataset.f ? `.cus-item[data-i="${item.dataset.i}"] [data-f="${a.dataset.f}"]` : '';
  $('cus-sheet').innerHTML = `${cusHeadHtml()}
    <div class="cus-lines-h"><h3>商品（${c.lines.length} 项）</h3><button type="button" class="btn-link" data-act="cus-name-all">名称没填的都填「支架」</button></div>
    ${c.lines.map(cusLineHtml).join('')}
    <div class="cus-total" id="cus-total"></div>
    ${cusFootHtml()}`;
  $('cus-title').textContent = c.id ? `报关单据 ${c.id}` : '新的一票报关单据';
  $('cus-del').hidden = !c.id;
  cusTotals();
  const el = at && document.querySelector(at);
  if (el) el.focus({ preventScroll: true });
}

function cusTotals() {
  const c = state.cus;
  let total = 0;
  let net = 0;
  let qty = 0;
  let okT = true;
  let okN = true;
  c.lines.forEach((l, i) => {
    const q = cusQty(l);
    qty += q;
    const out = document.querySelector(`.cus-item[data-i="${i}"] [data-out="qty"]`);
    if (out) out.textContent = q || '—';
    const a = purNum(l.amount);
    const n = purNum(l.net);
    if (Number.isFinite(a)) total += cents(a);
    else okT = false;
    if (Number.isFinite(n)) net += n;
    else okN = false;
  });
  const gross = purNum(c.gross);
  const light = okN && Number.isFinite(gross) && gross < cusRound(net, 4);
  const words = okT ? rmbUpper(total).replace('人民币', '') : '';
  $('cus-total').innerHTML = `<span>共 <b>${cusRound(qty)}</b> 件</span><span>总价 <b>${okT ? fmtUsd(total / 100) : '—'}</b> ${esc(words)}</span>
    <span>净重 <b>${okN ? cusRound(net, 4) : '—'}</b> kg</span><span>毛重 <b>${Number.isFinite(gross) ? gross : '—'}</b> kg${light ? ' <span class="need-text">毛重比净重还小</span>' : ''}</span>`;
}

// 只更新这一项里跟着变的几格，不整页重画（正在打字的格子不能丢光标）
function syncLine(i, skip) {
  const l = state.cus.lines[i];
  const box = document.querySelector(`.cus-item[data-i="${i}"]`);
  ['hs', 'name', 'price', 'amount', 'elements'].forEach((f) => {
    const el = box.querySelector(`[data-f="${f}"]`);
    if (f !== skip) el.value = l[f];
    el.classList.toggle('need', !el.value.trim());
  });
  box.querySelector('[data-act="cus-auto"]').hidden = l.elements_auto;
  cusTotals();
}

function onCusInput(e) {
  const c = state.cus;
  const t = e.target;
  if (t.id === 'cus-po' || t.type === 'checkbox' || t.type === 'file' || t.dataset.act === 'cus-move') return;
  if (t.dataset.req) t.classList.toggle('need', !t.value.trim());
  c.dirty = true;
  if (t.dataset.h) {
    const f = t.dataset.h;
    c[f] = t.value;
    if (f !== 'dest') c.touched.add(f);
    if (f === 'gross') cusTotals();
    return;
  }
  const box = t.closest('.cus-item');
  if (!box) return;
  const i = +box.dataset.i;
  const l = c.lines[i];
  if (t.dataset.p) {
    l.parts[+t.closest('tr').dataset.j].qty = t.value;
    cusRecalc(l);
    syncLine(i);
    return;
  }
  const f = t.dataset.f;
  if (!f || f === 'cls') return; // 换材质在 change 里处理
  l[f] = t.value;
  if (f === 'price') l.amountTyped = false;
  if (f === 'amount') l.amountTyped = t.value.trim() !== '';
  if (f === 'elements') l.elements_auto = false;
  cusRecalc(l);
  syncLine(i, f);
}

function onCusChange(e) {
  const c = state.cus;
  const t = e.target;
  if (t.id === 'cus-file') {
    if (t.files && t.files[0]) uploadCusAsset(state.cusUpKind, t.files[0]);
    t.value = '';
    return;
  }
  if (t.id === 'cus-seal') c.seal = t.checked;
  else if (t.id === 'cus-buyer_sign') c.buyer_sign = t.checked;
  else if (t.id === 'cus-confirm') {
    c.confirm = t.checked;
    c.touched.add('confirm');
  } else if (t.id === 'cus-exporter') renderCustoms();
  else if (t.id === 'cus-dest') {
    cusHeadDefaults();
    renderCustoms();
  } else if (t.id === 'cus-declare_date' && t.value && !c.touched.has('ship_by')) {
    c.ship_by = addMonths(t.value, cusCfg().ship_months || 1);
    $('cus-ship_by').value = c.ship_by;
  } else if (t.dataset.f === 'cls') setCusClass(+t.closest('.cus-item').dataset.i, t.value);
  else if (t.dataset.act === 'cus-move' && t.value) moveCusPart(+t.closest('.cus-item').dataset.i, +t.closest('tr').dataset.j, t.value);
  else return;
  c.dirty = true;
}

function setCusClass(i, key) {
  const l = state.cus.lines[i];
  const old = cusClass(l.cls);
  const now = cusClass(key);
  l.cls = key;
  if (now && (!l.hs || (old && l.hs === old.hs))) l.hs = now.hs;
  if (now && old && old.word && l.name.startsWith(old.word)) l.name = now.word + l.name.slice(old.word.length);
  cusRecalc(l);
  renderCustoms();
}

function moveCusPart(i, j, to) {
  const c = state.cus;
  const from = c.lines[i];
  const [p] = from.parts.splice(j, 1);
  if (to === 'new') c.lines.splice(i + 1, 0, cusLineIn({ ...from, price: '', amount: '', net: '', size: '', strength: '', elements_auto: true, parts: [p] }));
  else {
    c.lines[+to].parts.push(p);
    cusRecalc(c.lines[+to]);
  }
  cusRecalc(from);
  c.lines = c.lines.filter((l) => l.parts.length);
  renderCustoms();
  cusMsg('挪好了；数量变了的项，单价和净重请再核对');
}

async function uploadCusAsset(kind, file) {
  cusMsg('正在上传图片…');
  try {
    await postAsset(kind, file);
    if (!state.cus) return;
    renderCustoms();
    cusMsg('图片已换好', 'good');
  } catch (e) {
    cusMsg(`没传上：${e.message || e}`, 'bad');
  }
}

function onCusClick(e) {
  const c = state.cus;
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  e.preventDefault(); // 按钮在 label 里，别顺带点到输入框
  const act = b.dataset.act;
  const box = b.closest('.cus-item');
  const l = box && c.lines[+box.dataset.i];
  if (act === 'cus-po-add') addCusPo($('cus-po').value);
  else if (act === 'cus-po-drop') dropCusPo(b.dataset.key);
  else if (act === 'cus-up') {
    state.cusUpKind = b.dataset.kind;
    $('cus-file').click();
  } else if (act === 'cus-pick') {
    c[b.dataset.f] = b.dataset.v;
    c.touched.add(b.dataset.f);
    c.dirty = true;
    renderCustoms();
  } else if (act === 'cus-use') {
    l[b.dataset.f] = b.dataset.v;
    if (b.dataset.f === 'price') l.amountTyped = false;
    cusRecalc(l);
    c.dirty = true;
    renderCustoms();
  } else if (act === 'cus-auto') {
    l.elements_auto = true;
    cusRecalc(l);
    c.dirty = true;
    renderCustoms();
  } else if (act === 'cus-name-all') {
    const blank = c.lines.filter((x) => x.cls && !x.name.trim());
    blank.forEach((x) => {
      x.name = `${cusClass(x.cls).word}支架`;
      cusRecalc(x);
    });
    if (blank.length) c.dirty = true;
    renderCustoms();
    cusMsg(blank.length ? `填了 ${blank.length} 项` : '没有要填的（材质没选的不填）');
  } else if (act === 'cus-part-drop') {
    if (c.lines.reduce((s, x) => s + x.parts.length, 0) === 1) {
      cusMsg('至少要留一个零件', 'bad');
      return;
    }
    l.parts.splice(+b.closest('tr').dataset.j, 1);
    if (l.parts.length) cusRecalc(l);
    else c.lines.splice(c.lines.indexOf(l), 1);
    c.dirty = true;
    renderCustoms();
  }
}

// ---------------------------------------------------------------- 保存、导出、打印

async function saveCustoms() {
  const c = state.cus;
  const by = $('cus-by').value.trim();
  if (!by) {
    $('cus-by').focus();
    cusMsg('先填你的名字（记在跟进记录里）', 'bad');
    return null;
  }
  state.me = by;
  store(NAME_KEY, by);
  cusMsg('正在保存…');
  try {
    const head = {};
    ['id', 'exporter', 'declare_date', 'awb', 'contract_no', 'contract_date', 'ship_by', 'invoice_no', 'dest', 'trade', 'remark', 'confirm', 'pack', 'cartons', 'gross', 'seal', 'buyer_sign'].forEach((k) => (head[k] = c[k]));
    const doc = await postJSON('/api/customs/save', {
      by,
      customs: {
        ...head,
        orders: c.orders.map((o) => o.key),
        lines: c.lines.map((l) => ({
          cls: l.cls, hs: l.hs, name: l.name.trim(), unit: l.unit, price: l.amountTyped ? '' : l.price, amount: l.amountTyped ? l.amount : '', net: l.net,
          process: l.process, size: l.size, strength: l.strength, elements: l.elements, elements_auto: l.elements_auto,
          parts: l.parts.map((p) => ({ key: p.key, pn: p.pn, rev: p.rev, desc: p.desc, material: p.material, size: p.size, process: p.process, qty: p.qty })),
        })),
      },
    });
    const d = doc.customs;
    c.id = d.id;
    c.dirty = false;
    c.lack = d.lack;
    $('cus-title').textContent = `报关单据 ${c.id}`;
    $('cus-del').hidden = false;
    cusMsg(d.lack.length ? `已存草稿 ${d.id}，还差：${d.lack.slice(0, 5).join('；')}${d.lack.length > 5 ? ` 等 ${d.lack.length} 处` : ''}` : `已保存 ${d.id}：总价 ${fmtUsd(d.total)}`, d.lack.length ? '' : 'good');
    load();
    return d;
  } catch (e) {
    cusMsg(`没保存：${e.message || e}`, 'bad');
    return null;
  }
}

// 导出、打印前：先存，都填齐了才往下走；运单号可以空，但要问一声
async function readyCustoms() {
  const d = await saveCustoms();
  if (!d) return null;
  if (d.lack.length) {
    $('cus-msg').classList.add('bad');
    const first = document.querySelector('#cus-sheet .need');
    if (first) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return null;
  }
  return d.awb || confirm('提运单号还空着，导出来的报关单上那一格也是空的。继续吗？') ? d : null;
}

async function exportCustoms() {
  const d = await readyCustoms();
  if (!d) return;
  const a = document.createElement('a');
  a.href = `/api/customs/xlsx?id=${encodeURIComponent(d.id)}`;
  a.download = `${d.name}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function printCustoms() {
  const d = await readyCustoms();
  if (!d) return;
  try {
    const p = await cusFetch(`/api/customs/print?id=${encodeURIComponent(d.id)}`);
    const box = $('inv-print');
    box.innerHTML = p.html;
    await Promise.all([...box.querySelectorAll('img')].map((i) => i.decode().catch(() => {})));
    const title = document.title;
    document.title = p.name; // 存 PDF 时默认文件名：<运单号>报关单据
    window.print();
    setTimeout(() => (document.title = title), 500);
  } catch (e) {
    cusMsg(`打不出来：${e.message || e}`, 'bad');
  }
}

async function deleteCustoms(id) {
  const by = state.me || ($('cus-by').value || '').trim();
  if (!by) {
    cusMsg('先填你的名字', 'bad');
    return;
  }
  if (!confirm(`删掉 ${id} 吗？删了就找不回来了。`)) return;
  try {
    await postJSON('/api/customs/delete', { by, id });
    state.cus.dirty = false;
    closeCustoms();
    await load();
    toast(`已删掉 ${id}`);
  } catch (e) {
    cusMsg(`没删掉：${e.message || e}`, 'bad');
  }
}

// ---------------------------------------------------------------- 顶上「报关单」：新做一票、找做过的

function renderPastCustoms() {
  const q = $('cus-q').value.trim().toLowerCase();
  const all = cusCfg().list || [];
  const list = all.filter((x) => !q || [x.id, x.awb, x.dest, ...(x.pos || [])].some((v) => String(v || '').toLowerCase().includes(q)));
  const row = (x) => `<tr><td><button type="button" class="btn-link" data-cus-doc="${esc(x.id)}">${esc(x.awb || x.id)}</button>${x.complete ? '' : ' <span class="need-text">草稿</span>'}</td><td>${esc(fmtDay(x.date))}</td><td>${esc(x.dest || '')}</td><td>${esc((x.pos || []).join('、'))}</td>
    <td class="num">${x.total === null || x.total === undefined ? '' : fmtUsd(x.total)}</td><td>${esc(x.saved_by || '')}</td><td>${x.complete ? `<a href="/api/customs/xlsx?id=${encodeURIComponent(x.id)}" download>Excel</a>` : ''}</td></tr>`;
  $('cus-list').innerHTML = list.length
    ? `<table class="past"><thead><tr><th>运单号</th><th>申报日期</th><th>目的国</th><th>PO</th><th class="num">总价</th><th>谁存的</th><th></th></tr></thead><tbody>${list.slice(0, 100).map(row).join('')}</tbody></table>`
    : `<p class="muted">${all.length ? '没找到。' : '还没做过。'}</p>`;
}

function openCusDialog() {
  $('cus-new').value = '';
  $('cus-q').value = '';
  $('cus-dlg-msg').textContent = '';
  renderPastCustoms();
  showDialog('cus-dialog');
}

function startCusNew() {
  const key = pickOrder($('cus-new').value, (t, cls) => dialogMsg('cus-dlg-msg', t, cls));
  if (!key) return;
  $('cus-dialog').close();
  openCustoms([key]);
}

function fillCusPoList() {
  $('cus-po-list').innerHTML = state.orders.map((o) => `<option value="${esc(`${o.po}（${o.supplier || ''}）`)}">${esc((o.lines || []).slice(0, 3).map((l) => l.pn).join(' '))}</option>`).join('');
}

function initCustoms() {
  $('cus-start').addEventListener('click', openCusDialog);
  $('cus-new-go').addEventListener('click', startCusNew);
  $('cus-new').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      startCusNew();
    }
  });
  $('cus-q').addEventListener('input', renderPastCustoms);
  $('cus-back').addEventListener('click', closeCustoms);
  $('cus-save').addEventListener('click', saveCustoms);
  $('cus-xlsx').addEventListener('click', exportCustoms);
  $('cus-print-btn').addEventListener('click', printCustoms);
  $('cus-del').addEventListener('click', () => deleteCustoms(state.cus.id));
  const sheet = $('cus-sheet');
  sheet.addEventListener('input', onCusInput);
  sheet.addEventListener('change', onCusChange);
  sheet.addEventListener('click', onCusClick);
  sheet.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'cus-po') addCusPo(e.target.value);
  });
  ['cus-new', 'cus-sheet'].forEach((id) => $(id).addEventListener('focusin', (e) => (e.target.id === 'cus-new' || e.target.id === 'cus-po') && fillCusPoList()));
  document.addEventListener('click', (e) => {
    const make = e.target.closest('[data-cus]');
    const open = e.target.closest('[data-cus-doc]');
    if (make) {
      const o = state.orders.find((x) => rowKey(x) === make.dataset.cus) || {};
      const done = (o.customs || []).map((x) => x.awb || x.id).join('、');
      if (!done || confirm(`这个 PO 做过报关单据了（${done}）。再做新的一票吗？要改原来的，请点零件上面「报关单据」后面的号码。`)) openCustoms([make.dataset.cus]);
    } else if (open) {
      if ($('cus-dialog').open) $('cus-dialog').close();
      openCustomsDoc(open.dataset.cusDoc);
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (!state.cus || !state.cus.dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

initCustoms();
