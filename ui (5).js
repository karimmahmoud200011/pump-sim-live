const ENGINE = new Engine();
ENGINE.start();

const CV = document.getElementById('line'), ctx = CV.getContext('2d');
const SP = document.getElementById('spark'), sctx = SP.getContext('2d');
const GATES = [
  {key:'holders', label:'HOLDER CONCENTRATION'},
  {key:'liquidity', label:'LIQUIDITY'},
  {key:'mint', label:'MINT AUTHORITY'},
];
let S = null, coins = new Map(), prevVerdict = new Map(), lastArm = {}, armCounts = {holders:0,liquidity:0,mint:0,other:0};

function fit(c){const r=c.getBoundingClientRect(),d=devicePixelRatio||1;c.width=r.width*d;c.height=r.height*d;
  const x=c.getContext('2d');x.setTransform(d,0,0,d,0,0);return {w:r.width,h:r.height};}

function money(v){const s=v<0?'-':'';return s+'$'+Math.abs(v).toFixed(2);}
function pct(v){return (v*100).toFixed(1)+'%';}
function shortP(v){ if(!v) return '—'; if(v>=0.01) return v.toFixed(4); if(v>=0.0001) return v.toFixed(6); return v.toExponential(2);}

function gateX(i,w){ return w*0.30 + i*(w*0.155); }

function drawLine(t){
  const {w,h} = fit(CV);
  ctx.clearRect(0,0,w,h);
  const ox = w*0.5, oy = 34, r=20;
  ctx.save();
  ctx.strokeStyle='rgba(155,123,255,.45)'; ctx.lineWidth=2;
  for(let i=0;i<7;i++){
    const a = Math.PI*0.15 + i*(Math.PI*0.7/6);
    const wob = Math.sin(t/520 + i)*10;
    ctx.beginPath(); ctx.moveTo(ox,oy);
    ctx.quadraticCurveTo(ox+Math.cos(a)*40, oy+30+wob*0.4, ox+Math.cos(a)*62, oy+44+wob);
    ctx.stroke();
  }
  ctx.fillStyle='#0b0e13'; ctx.beginPath(); ctx.arc(ox,oy,r,0,7); ctx.fill();
  ctx.strokeStyle='#2b3644'; ctx.lineWidth=2; ctx.stroke();
  ctx.fillStyle='#9b7bff'; ctx.beginPath(); ctx.arc(ox-6,oy-3,2.4,0,7); ctx.fill();
  ctx.beginPath(); ctx.arc(ox+6,oy-3,2.4,0,7); ctx.fill();
  ctx.restore();

  const ty = h*0.62;
  ctx.strokeStyle='#16202b'; ctx.lineWidth=26; ctx.lineCap='round';
  ctx.beginPath(); ctx.moveTo(24,ty); ctx.lineTo(w-24,ty); ctx.stroke();
  ctx.strokeStyle='#1d2a38'; ctx.lineWidth=2;
  ctx.beginPath(); ctx.moveTo(24,ty); ctx.lineTo(w-24,ty); ctx.stroke();
  for(let x=24;x<w-24;x+=26){ctx.strokeStyle='rgba(57,208,255,.06)';ctx.beginPath();ctx.moveTo(x,ty-13);ctx.lineTo(x,ty+13);ctx.stroke();}

  GATES.forEach((g,i)=>{
    const gx = gateX(i,w);
    const active = lastArm[g.key] && (t - lastArm[g.key]) < 900;
    ctx.strokeStyle = active ? 'rgba(255,77,94,.9)' : 'rgba(120,140,160,.35)';
    ctx.lineWidth = active ? 4 : 2;
    ctx.beginPath(); ctx.moveTo(gx, ty-34); ctx.lineTo(gx, ty-8); ctx.stroke();
    const headY = active ? ty-14 : ty-40;
    ctx.fillStyle = active ? '#ff4d5e' : '#22303f';
    ctx.fillRect(gx-11, headY, 22, 9);
    ctx.fillStyle = active ? '#ff8a95' : '#5b6b7c';
    ctx.font='9px ui-monospace,monospace'; ctx.textAlign='center';
    ctx.fillText(g.label, gx, ty-52);
    ctx.fillStyle='#2a3644';
    ctx.fillRect(gx-1, ty-46, 2, 6);
  });

  const tt = Date.now();
  for(const c of coins.values()){
    const age = (tt - c.born)/1000;
    let x, y = ty, alpha = 1, r0 = 15;
    const g1 = gateX(0,w), g2 = gateX(1,w), g3 = gateX(2,w);
    if(c.state==='incoming'){ x = 40 + (g1-40)*Math.min(1, age/2.8); }
    else if(c.state==='inspecting'){ x = g1 + Math.sin(age*4)*4 + 10; }
    else if(c.state==='accepted' || c.state==='traded'){
      const since = (tt - (c.verdictAt||tt))/1000;
      x = g3 + 30 + Math.min(1, since/2.2)*(w-40-(g3+30));
      if(since>7.0){ alpha = Math.max(0, 1-(since-7.0)/1.5); }
    } else if(c.state==='rejected' || c.state==='skipped'){
      const since = (tt - (c.verdictAt||tt))/1000;
      x = g1 + 10;
      y = ty + 16*since + 14*since*since;
      alpha = Math.max(0, 1 - since/8.0);
      r0 = 15*(1-Math.min(0.45,since/6));
    } else { x = 40; }
    if(alpha<=0.02) continue;
    ctx.save(); ctx.globalAlpha = alpha;
    const col = c.state==='rejected' ? '#ff4d5e' : c.state==='skipped' ? '#ffb020'
              : (c.state==='accepted'||c.state==='traded') ? '#22e07a'
              : c.state==='inspecting' ? '#39d0ff' : '#6f8199';
    ctx.fillStyle='#0b1017'; ctx.strokeStyle=col; ctx.lineWidth=2;
    ctx.beginPath(); ctx.arc(x,y,r0,0,7); ctx.fill(); ctx.stroke();
    ctx.fillStyle=col; ctx.font='8px ui-monospace,monospace'; ctx.textAlign='center';
    ctx.fillText((c.symbol||'?').slice(0,5), x, y+3);
    if(c.state==='rejected' || c.state==='skipped'){
      ctx.fillStyle = c.state==='rejected' ? '#ff8a95' : '#ffc861';
      ctx.font='9px ui-monospace,monospace'; ctx.textAlign='left';
      const tag = (c.state==='rejected'?'✕ ':'— ')+(c.reasons&&c.reasons[0]?c.reasons[0]:'rug check');
      ctx.fillText(tag.slice(0,34), Math.min(x+20, w-230), y-8);
    }
    ctx.restore();
  }
  ctx.fillStyle='#43525f'; ctx.font='9.5px ui-monospace,monospace'; ctx.textAlign='left';
  ctx.fillText('NEW COIN →', 26, ty+34);
  ctx.textAlign='right'; ctx.fillText('→ OPEN TRADE', w-26, ty+34);
}

function drawSpark(){
  const {w,h} = fit(SP); sctx.clearRect(0,0,w,h);
  const pts = (S&&S.equity)||[]; if(pts.length<2){return;}
  const vs = pts.map(p=>p[1]); const mn = Math.min(...vs), mx = Math.max(...vs);
  const pad = (mx-mn)*0.15 || 1;
  const x = i => 6 + i*(w-12)/(pts.length-1);
  const y = v => h-8 - ((v-(mn-pad))/((mx+pad)-(mn-pad)))*(h-16);
  const base = y(100);
  sctx.strokeStyle='#1b2430'; sctx.setLineDash([3,3]); sctx.beginPath();
  sctx.moveTo(0,base); sctx.lineTo(w,base); sctx.stroke(); sctx.setLineDash([]);
  const up = vs[vs.length-1] >= 100;
  const grad = sctx.createLinearGradient(0,0,0,h);
  grad.addColorStop(0, up?'rgba(34,224,122,.28)':'rgba(255,77,94,.28)');
  grad.addColorStop(1,'rgba(0,0,0,0)');
  sctx.beginPath(); sctx.moveTo(x(0),y(vs[0]));
  vs.forEach((v,i)=>sctx.lineTo(x(i),y(v)));
  sctx.lineTo(x(vs.length-1),h); sctx.lineTo(x(0),h); sctx.closePath();
  sctx.fillStyle=grad; sctx.fill();
  sctx.beginPath(); sctx.moveTo(x(0),y(vs[0]));
  vs.forEach((v,i)=>sctx.lineTo(x(i),y(v)));
  sctx.strokeStyle= up?'#22e07a':'#ff4d5e'; sctx.lineWidth=1.6; sctx.stroke();
}

function feedBadge(){
  const fb = document.getElementById('feedbadge');
  const f = ENGINE.feed;
  const stale = f.status==='live' && f.last_event && (S.now - f.last_event) > 25;
  let cls = '', label = f.status;
  if (f.status === 'live' && !stale) { cls = 'live'; label = 'live'; }
  else if (f.status === 'live' && stale) { cls = 'warn'; label = 'stalled ' + Math.round(S.now - f.last_event) + 's'; }
  else if (f.status === 'reconnecting') { cls = 'bad'; label = 'reconnecting #' + f.reconnects; }
  else { cls = 'warn'; label = 'connecting'; }
  fb.className = 'badge ' + cls;
  fb.innerHTML = '<span class="dot"></span><b>' + label + '</b>';
}

function render(){
  if(!S) return;
  const st = S.stats;
  document.getElementById('solp').textContent = '$'+S.sol_usd.toFixed(2);
  document.getElementById('up').textContent = Math.floor(S.uptime/60)+'m'+String(Math.floor(S.uptime%60)).padStart(2,'0')+'s';
  feedBadge();
  document.getElementById('k-cash').textContent = money(st.bankroll);
  document.getElementById('k-cash-s').textContent = 'start $100.00';
  document.getElementById('k-eq').textContent = money(st.equity);
  const pnl = st.pnl, pnlEl = document.getElementById('k-pnl');
  pnlEl.textContent = (pnl>=0?'+':'')+money(pnl);
  pnlEl.className = 'v '+(pnl>=0?'pos':'neg');
  document.getElementById('k-pnl-s').textContent = (pnl>=0?'+':'')+pct(st.pnl_pct)+' · realised '+money(st.realised);
  document.getElementById('k-open').textContent = st.open;
  document.getElementById('k-open-s').textContent = 'unrealised '+money(st.unreal);
  document.getElementById('k-wr').textContent = st.closed? (st.win_rate*100).toFixed(0)+'%' : '—';
  document.getElementById('k-wr-s').textContent = st.closed+ ' closed · '+st.wins+'W / '+st.losses+'L';
  document.getElementById('k-det').textContent = st.detected;
  document.getElementById('k-det-s').textContent = st.accepted+' passed · '+st.rejected+' rejected';
  document.getElementById('eq-em').textContent = money(st.equity);

  const total = Object.values(armCounts).reduce((a,b)=>a+b,0)||1;
  document.getElementById('arms').innerHTML = GATES.map(g=>{
    const n = armCounts[g.key]||0, p = Math.round(n/total*100);
    return `<div class="arm"><div class="name">${g.label.split(' ')[0]}</div>
      <div class="track"><i style="width:${p}%"></i></div><div class="n">${n}</div></div>`;
  }).join('') + `<div class="arm" style="color:#7b8b9c;font-size:10.5px;margin-top:2px">
      checks: ${st.check_ms&&st.check_ms.length?Math.round(st.avg_check_ms)+'ms avg':'—'} · spacing ${S.cfg.check_spacing}s</div>`;

  const ob = document.getElementById('open-tb');
  ob.innerHTML = S.positions.length? S.positions.map(p=>`
    <tr><td><span class="sym">${p.symbol}</span><div class="sub">${p.id}</div></td>
      <td>${shortP(p.entry)}</td><td>${shortP(p.price)}</td><td>${money(p.size)}</td>
      <td>${money(p.value)}</td>
      <td class="${p.upnl>=0?'pos':'neg'}">${(p.upnl>=0?'+':'')+money(p.upnl)}<div class="sub">${pct(p.upnl_pct)}</div></td>
      <td>${pct(p.mfe)}</td><td>${p.age.toFixed(0)}s</td></tr>`).join('')
    : '<tr><td colspan="8" class="empty">no open trades yet</td></tr>';

  const lb = document.getElementById('log-tb');
  lb.innerHTML = S.trades.length? S.trades.map(t=>`
    <tr><td><span class="sym">${t.symbol}</span><div class="sub">${t.mint}</div></td>
      <td>${shortP(t.entry)}</td><td>${shortP(t.exit)}</td><td>${money(t.size)}</td>
      <td class="${t.pnl>=0?'pos':'neg'}">${(t.pnl>=0?'+':'')+money(t.pnl)}</td>
      <td class="${t.pnl>=0?'pos':'neg'}">${(t.pnl_pct>=0?'+':'')+pct(t.pnl_pct)}</td>
      <td>${pct(t.mfe)}</td><td>${t.held.toFixed(0)}s</td>
      <td><span class="sub">${t.reason}</span></td></tr>`).join('')
    : '<tr><td colspan="9" class="empty">no closed trades yet</td></tr>';

  const f = S.feed;
  document.getElementById('feed').innerHTML =
    `<div>frames <b>${f.frames}</b></div><div>create events <b>${f.creates}</b></div>
     <div>trade events parsed <b>${f.trades}</b></div><div>trades on watched coins <b>${f.trade_watch}</b></div>
     <div>reconnects <b>${f.reconnects}</b></div><div>feed errors <b>${f.errs}</b></div>
     <div>rpc calls <b>${ENGINE.rpc_calls}</b> · errors <b>${ENGINE.rpc_errors}</b></div>
     <div>last event <b>${f.last_event?Math.max(0,Math.round(S.now-f.last_event))+'s ago':'—'}</b></div>
     <div>rule set <b>SL ${(S.cfg.sl*100).toFixed(1)}% · TP ${(S.cfg.tp*100).toFixed(0)}% · hold ${S.cfg.max_hold}s · $${S.cfg.position}/trade</b></div>`;
}

function poll(){
  try{
    S = ENGINE.state();
    for(const c of S.line){
      const key = c.mint;
      if(!coins.has(key)) coins.set(key,{born:Date.now(), state:null, symbol:c.symbol, verdictAt:null, reasons:[]});
      const o = coins.get(key);
      if(o.state!==c.state){
        o.state = c.state;
        if(c.state==='rejected'||c.state==='skipped'||c.state==='accepted'||c.state==='traded') o.verdictAt = Date.now();
        if(c.state==='rejected' && !prevVerdict.has(key+'v')){
          prevVerdict.set(key+'v',1);
          const arm = c.arm||'other'; armCounts[arm]=(armCounts[arm]||0)+1; lastArm[arm]=Date.now();
        }
      }
      o.reasons = c.reasons||[];
    }
    const t = Date.now();
    for(const [k,o] of coins){ if((o.state==='rejected'||o.state==='skipped') && o.verdictAt && t-o.verdictAt>9000) coins.delete(k);
      if((o.state==='accepted'||o.state==='traded') && o.verdictAt && t-o.verdictAt>9000) coins.delete(k); }
    if(coins.size>60){ const ks=[...coins.keys()].slice(0,coins.size-60); ks.forEach(k=>coins.delete(k)); }
    render();
  }catch(e){
    const fb = document.getElementById('feedbadge');
    fb.className='badge bad'; fb.innerHTML='<span class="dot"></span><b>error</b>';
  }
}
function loop(t){ drawLine(t); requestAnimationFrame(loop); }
requestAnimationFrame(loop);
setInterval(drawSpark, 900);
poll(); setInterval(poll, 1000);
