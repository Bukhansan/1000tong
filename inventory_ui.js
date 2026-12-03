'use strict';

const V4Inventory = (() => {
  const selected = new Map();
  const el = id => document.getElementById(id);
  const copyId = () => crypto.randomUUID();
  const entry = g => invEntry(g) ?? {copies:null,main:null,prior:Inventory.card(state.generalTraining?.[g.id])};
  const chosen = (g, row) => row.copies?.find(copy => copy.id === selected.get(g.id)) ?? Inventory.main(row);
  const cap = g => catalog?.promotion_rules?.[g.stars]?.max;
  const generalOwned = g => state.ownedGenerals.includes(g.name);
  function setGeneral(g, owned) {
    state.ownedGenerals = state.ownedGenerals.filter(name => name !== g.name);
    if (owned) state.ownedGenerals.push(g.name);
  }
  function setTactic(t, owned) {
    const key = Army.key(t.name);
    state.ownedTactics = state.ownedTactics.filter(name => Army.key(name) !== key);
    if (owned) state.ownedTactics.push(t.name);
  }
  const tacticRow = t => userInventory().tactics[Army.key(t.name)] ?? {learned:ownsTactic(t.name) ? true : null,count:null,level:null};
  function refresh() {
    updateHeaderCounts();
    renderTrialGenerals();
    renderGenerals();
    renderTactics();
    if (!el('tab-decks')?.classList.contains('hidden')) renderDecks();
  }
  function change(operation) {
    const before = structuredClone(state);
    operation();
    if (!saveState()) {
      Object.assign(state,before);
      showToast('브라우저 저장 공간을 확인한 뒤 다시 시도하세요.');
      return false;
    }
    refresh();
    return true;
  }
  const button = (index, action, mark, label, disabled=false) =>
    `<button type="button" class="army-btn v4-step" data-v4="${action}" data-index="${index}" aria-label="${label}" ${disabled?'disabled':''}>${mark}</button>`;
  function general(g, index) {
    const owned=generalOwned(g), row=entry(g), copy=chosen(g,row), max=cap(g);
    const count=row.copies?.length ?? (owned ? null : 0);
    if (g.trialOnly) return '<p class="lab-note">체험 장수 선택에서 이용</p>';
    const canEdit=owned && Boolean(g.id);
    const rank=copy.promoted;
    return `<div class="v4-card-controls">
      <div class="v4-row compact">${button(index,'owned',owned?'보유 중':'미보유',owned?'보유 해제':'보유 추가')}
      ${g.id ? `<span class="push muted">수량</span>${button(index,'minus','−','보유 수량 감소',!count)}
      <output>${count===null?'미확인':count+'장'}</output>${button(index,'plus','+','보유 수량 증가')}` : ''}</div>
      ${row.copies?.length>1 ? `<label class="v4-row">카드
        <select data-v4="copy" data-index="${index}">${row.copies.map((c,i)=>option(c.id,`카드 ${i+1}${c.id===row.main?' · 주력':''}`,copy.id)).join('')}</select>
        ${copy.id!==row.main ? button(index,'main','주력 지정','선택 카드 주력 지정') : ''}
      </label>` : ''}
      ${canEdit ? `<div class="v4-row compact"><small>진급</small>
        <span class="shields" aria-label="진급 ${rank ?? '미확인'} / ${max ?? '미확인'}">${Array.from({length:max ?? 0},(_,i)=>`<i aria-hidden="true" class="shield ${rank>i?'on':''} ${rank==null?'unknown':''}"></i>`).join('')}</span>
        <span class="push">${button(index,'rank-down','−','진급 감소',!rank||!max)}</span>
        <span>${rank ?? '?'}/${max ?? '?'}</span>${button(index,'rank-up','+','진급 증가',!max||rank>=max)}</div>
        <label class="v4-row"><input type="checkbox" data-v4="awake" data-index="${index}" ${copy.awakened===true?'checked':''} ${copy.awakened===null?'data-unknown':''}>각성 완료${copy.awakened===null?' (미확인)':''}</label>
        <p class="lab-note">${copy.level ? 'Lv.'+copy.level : '레벨 미확인'} · ${esc(copy.status ?? '보유 유형 미확인')}</p>` : ''}
    </div>`;
  }
  function bindGenerals(grid, list) {
    grid.querySelectorAll('[data-unknown]').forEach(input=>input.indeterminate=true);
    grid.onchange = ({target}) => {
      const g=list[Number(target.dataset.index)];
      if (!g) return;
      if (target.dataset.v4==='copy') {
        selected.set(g.id,target.value);
        renderGenerals();
      }
      if (target.dataset.v4==='awake') change(()=>{
        const row=entry(g);
        chosen(g,row).awakened=target.checked;
        userInventory().cards[g.id]=row;
      });
    };
    grid.onclick = event => {
      const target=event.target.closest('button[data-v4]');
      const g=list[Number(target?.dataset.index)];
      if (!g) return;
      const action=target.dataset.v4, row=entry(g), card=chosen(g,row);
      const owned=generalOwned(g);
      if (owned && (action==='owned' || action==='minus' && row.copies.length===1)
        && !window.confirm(g.name+'의 보유 등록을 해제할까요?')) return;
      if (action==='minus' && row.copies?.length>1 && !window.confirm('선택한 '+g.name+' 카드 한 장을 제거할까요?')) return;
      const restoreFocus = target.matches(':focus');
      if (!change(()=>{
        if (action==='owned') {
          setGeneral(g,!owned);
          if (g.id && owned && row.copies) {
            row.prior=Inventory.card(Inventory.main(row));
            row.copies=[];
            row.main=null;
          } else if (g.id && !owned && !row.copies?.length) row.copies=null;
        } else if (action==='plus') {
          const next={id:copyId(),...Inventory.card(row.copies?.length ? {} : row.prior)};
          (row.copies ??= []).push(next);
          row.main ??= next.id;
          selected.set(g.id,next.id);
          setGeneral(g,true);
        } else if (action==='minus') {
          if (row.copies.length===1) row.prior=Inventory.card(card);
          row.copies=row.copies.filter(c=>c.id!==card.id);
          if (row.main===card.id) row.main=row.copies[0]?.id ?? null;
          selected.delete(g.id);
          setGeneral(g,row.copies.length>0);
        } else if (action==='main') row.main=card.id;
        else if (action==='rank-up') card.promoted=Math.min(cap(g),(card.promoted ?? 0)+1);
        else if (action==='rank-down') card.promoted=Math.max(0,card.promoted-1);
        if (g.id) userInventory().cards[g.id]=row;
      })) return;
      if (restoreFocus) grid.querySelector(`[data-index="${target.dataset.index}"][data-v4="${action}"]:not(:disabled)`)?.focus({preventScroll:true});
    };
  }
  function tactic(t, index) {
    const owned=ownsTactic(t.name), row=tacticRow(t), used=tacticAssignments(t.name);
    const limit=t.equip_limit, count=owned ? row.count : 0;
    return `<article class="army-panel v4-tactic">
      <h3 class="army-heading">${esc(t.name)} · ${esc(t.rank ?? '등급 미확인')}</h3>
      <p class="lab-note">전승 ${esc(t.sources?.join(', ')||'미확인')} · 게임 장착 상한 ${limit ?? '미확인'}</p>
      <label class="v4-row"><input type="checkbox" data-v4="t-owned" data-index="${index}" ${owned?'checked':''}>습득 완료</label>
      <div class="v4-row"><span>장착 가능 수량</span>${button(index,'t-minus','−','전법 수량 감소',!count||count<=used.length||count<=1)}
        <output>${count ?? '미확인'}</output>${button(index,'t-plus','+','전법 수량 증가',!owned||!limit||count>=limit)}</div>
      <p class="lab-note">사용 중 ${used.length} · 미사용 ${count===null?'미확인':Math.max(0,count-used.length)}
        ${used.length?' · '+esc(used.map(a=>teamNumber(a.team.index)+' '+a.member).join(', ')):''}</p>
      ${owned?`<label class="v4-row">전법 레벨 <select data-v4="t-level" data-index="${index}">
        ${option('','미확인',String(row.level ?? ''))}${Array.from({length:10},(_,i)=>option(String(i+1),String(i+1),String(row.level))).join('')}</select></label>`:''}
    </article>`;
  }
  function bindTactics(grid,list) {
    const edit = target => {
      const t=list[Number(target?.dataset.index)];
      if (!t) return;
      const action=target.dataset.v4, row={...tacticRow(t)}, used=tacticAssignments(t.name).length;
      if (action==='t-owned' && !target.checked && used) {
        target.checked=true;
        showToast('부대에서 전법을 해제한 뒤 보유 상태를 변경하세요.');
        return;
      }
      change(()=>{
        if (action==='t-owned') {
          row.learned=target.checked;
          row.count=target.checked ? null : 0;
          setTactic(t,target.checked);
        } else if (action==='t-plus') row.count=Math.min(t.equip_limit,Math.max(used,(row.count ?? 0)+1));
        else if (action==='t-minus') row.count=Math.max(used,1,row.count-1);
        else if (action==='t-level') row.level=target.value ? Number(target.value) : null;
        userInventory().tactics[Army.key(t.name)]=row;
      });
    };
    grid.onclick = event => edit(event.target.closest('button[data-v4]'));
    grid.onchange = event => edit(event.target);
  }
  function generalStats() {
    const generals=getAllGenerals().filter(g=>!g.trialOnly && generalOwned(g));
    const cards=generals.flatMap(g=>(invEntry(g)?.copies ?? []).filter(c=>c.status!=='체험').map(c=>({...c,stars:g.stars})));
    return {generals,cards,unknown:generals.filter(g=>!invEntry(g)?.copies).length};
  }
  function generalSummary() {
    const {generals,cards,unknown}=generalStats();
    return `보유 장수 ${generals.length}종 · 확인 카드 ${cards.length}장 · 5성 ${cards.filter(c=>c.stars===5).length}장 · 4성 ${cards.filter(c=>c.stars===4).length}장 · 체험 ${activeTrials().length}종 · 수량 미확인 ${unknown}종`;
  }
  function header() {
    const {generals,cards}=generalStats();
    const all=getAllTactics(), owned=all.filter(t=>ownsTactic(t.name));
    const known=owned.filter(t=>tacticRow(t).count!==null);
    const used=all.reduce((sum,t)=>sum+tacticAssignments(t.name).length,0);
    const count=known.reduce((sum,t)=>sum+tacticRow(t).count,0);
    const unused=known.reduce((sum,t)=>sum+Math.max(0,tacticRow(t).count-tacticAssignments(t.name).length),0);
    el('header-general-count').textContent=`${generals.length}종 · 확인 ${cards.length}장`;
    el('header-trial-count').textContent=`${activeTrials().length}종`;
    el('header-tactic-count').textContent=`${owned.length}종 · 확인 ${count}개`;
    el('v4-tactic-summary').textContent=`보유 ${owned.length}종 · 확인된 장착 수량 ${count}개 · 사용 중 ${used}개 · 확인된 미사용 ${unused}개 · 수량 미확인 ${owned.length-known.length}종`;
  }
  return {general,tactic,bindGenerals,bindTactics,header,generalSummary,change,refresh,entry,setGeneral,setTactic,tacticRow,copyId,cap};
})();
