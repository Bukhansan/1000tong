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
  function changeTactic(t, input) {
    const owned=input.checked;
    if (!owned && tacticAssignments(t.name).length) {
      input.checked=ownsTactic(t.name);
      showToast('부대에서 전법을 해제한 뒤 보유 상태를 변경하세요.');
      return;
    }
    if (!change(()=>{
      const previous=tacticRow(t);
      userInventory().tactics[Army.key(t.name)]={...previous,learned:owned,count:owned?(previous.count||1):previous.count};
      setTactic(t,owned);
    })) input.checked=ownsTactic(t.name);
  }
  const tacticRow = t => userInventory().tactics[Army.key(t.name)] ?? {learned:ownsTactic(t.name) ? true : null,count:null,level:null};
  function refresh() {
    updateHeaderCounts();
    renderTrialGenerals();
    renderGenerals();
    renderTactics();
    if (!el('tab-decks')?.classList.contains('hidden')) renderDecks();
  }
  function change(operation,refreshAfter=true) {
    const before=structuredClone(state), protectedBefore=protectedAssetState();
    try {
      operation();
      const conflict=protectedAssetError(protectedBefore);
      if (conflict) throw new Error(conflict);
      if (!saveState()) throw new Error('브라우저 저장 공간을 확인한 뒤 다시 시도하세요.');
    } catch(error) {
      state=before;
      showToast(error.message);
      if (refreshAfter) refresh();
      return false;
    }
    if (refreshAfter) refresh();
    return true;
  }
  const button = (index, action, mark, label, disabled=false) =>
    `<button type="button" class="army-btn v4-step" data-v4="${action}" data-index="${index}" aria-label="${label}" ${disabled?'disabled':''}>${mark}</button>`;
  function shields(g) {
    const max=cap(g), rank=chosen(g,entry(g)).promoted;
    return `<span class="shields" aria-label="진급 ${rank ?? '미확인'} / ${max ?? '미확인'}">${Array.from({length:max ?? 0},(_,i)=>`<svg aria-hidden="true" width="13" height="18" viewBox="0 0 14 19"><path fill="${rank>i?'#d97979':'#c9ae64'}" d="M7 1 13 4 11 12 7 18 3 12 1 4Z"/></svg>`).join('')}</span>`;
  }
  function ownedButton(g,index) {
    if(g.trialOnly)return activeTrials().includes(g.name)?'<small class="v42-green">체험 중</small>':'';
    const owned=generalOwned(g);
    return button(index,'owned',owned?'보유 중':entry(g).pendingOwnership?'보유 유형 미확정':'미보유',owned?'보유 해제':'보유 추가');
  }
  function general(g,index) {
    if(g.trialOnly||!g.id)return '';
    const owned=generalOwned(g), row=entry(g), copy=chosen(g,row), max=cap(g);
    const count=row.copies?.length ?? (owned?null:0);
    const inherited=V42.transfer(g);
    const pendingSource=!inherited&&g.inherit&&tacticById.get(g.inherit_tactic_id)?.sources?.includes(g.name);
    return `<div class="v4-card-controls v42-pairs">
      <div><div class="v4-row compact"><small>수량</small>${button(index,'minus','−','보유 수량 감소',!count)}<output>${count??'—'}</output>${button(index,'plus','+','보유 수량 증가')}</div><label><input type="checkbox" data-v4="transfer" data-index="${index}" ${inherited&&ownsTactic(inherited.name)?'checked':''} ${!inherited?'disabled':''}> 전법 전승 완료</label>${pendingSource?'<small>전승 출처 근거 확인 필요</small>':''}</div>
      <div><div class="v4-row compact"><small>진급</small>${button(index,'rank-down','−','진급 감소',!owned||!max||!copy.promoted)}<output>${copy.promoted??'—'}</output>${button(index,'rank-up','+','진급 증가',!owned||!max||copy.promoted>=max)}</div><label><input type="checkbox" data-v4="awake" data-index="${index}" ${copy.awakened===true?'checked':''} ${copy.awakened===null?'data-unknown':''} ${owned?'':'disabled'}> 각성 완료</label></div>
    </div>`;
  }
  function bindGenerals(grid, list) {
    grid.querySelectorAll('[data-unknown]').forEach(input=>input.indeterminate=true);
    grid.onchange = ({target}) => {
      if (target.dataset.v4==='copy') {
        const g=list[Number(target.dataset.index)];
        if (g) {selected.set(g.id,target.value);renderGenerals();}
        return;
      }
      void withStateWrite(()=>{
        const g=list[Number(target.dataset.index)];
        if (!g) return;
        if (target.dataset.v4==='transfer') {
          const tactic=V42.transfer(g);
          if(tactic)changeTactic(tactic,target);
        }
        if (target.dataset.v4==='awake') change(()=>{
          const row=entry(g);
          chosen(g,row).awakened=target.checked;
          userInventory().cards[g.id]=row;
        });
      }).then(ok=>{if(ok===false&&target.isConnected) renderGenerals();});
    };
    grid.onclick = event => {
      const target=event.target.closest('button[data-v4]');
      const g=list[Number(target?.dataset.index)];
      if (!g) return;
      void withStateWrite(()=>{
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
            selected.delete(g.id);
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
          if (action==='owned'||action==='plus')delete row.pendingOwnership;
          if (g.id) userInventory().cards[g.id]=row;
        })) return;
        if (restoreFocus) grid.querySelector(`[data-index="${target.dataset.index}"][data-v4="${action}"]:not(:disabled)`)?.focus({preventScroll:true});
      });
    };
  }
  function tactic(t,index) {
    const owned=ownsTactic(t.name), row=tacticRow(t);
    const sources=t.sources?.map(name=>{
      const general=catalog?.generals.find(g=>g.name===name);
      return general&&t.source_general_ids?.includes(general.id)?name:name+' (연결 확인 필요)';
    });
    return `<article class="army-panel v4-tactic">
      <div class="v42-line"><h3>${esc(t.name)} <span data-grade="${esc(t.rank??'')}">${esc(t.rank??'')}</span></h3><small>${owned?(tacticTrainingRequired(t.name)?'훈련 필요 '+row.trainingProgress+'%':'보유 중'+([0,1].includes(row.observedRemaining)?' · 배치 가능 '+row.observedRemaining+'/1':'')):'미보유'}</small></div>
      <small>전승 장수 · ${esc(sources?.join(' · ')||'—')}</small>
      ${tacticAssignments(t.name).map(({team})=>assignmentBadge(team)).join('')}
      <div class="v42-pairs">
       <label><input type="checkbox" data-v4="t-owned" data-index="${index}" ${owned?'checked':''}> ${tacticTrainingRequired(t.name)?'습득 · 훈련 필요':'습득 완료'}</label>
       <label>탁본 수량 <input type="number" min="0" step="1" inputmode="numeric" data-v4="t-rubbing" data-index="${index}" value="${row.rubbingCount??''}" placeholder="미확인"></label>
      </div>
      ${owned&&tacticTrainingRequired(t.name)?'<button type="button" class="army-btn" data-v4="t-trained" data-index="'+index+'">훈련 완료 확인</button>':''}
    </article>`;
  }
  function bindTactics(grid,list) {
    const edit = target => {
      const t=list[Number(target?.dataset.index)];
      if (!t) return;
      const action=target.dataset.v4, row={...tacticRow(t)}, used=tacticAssignments(t.name).length;
      if (action==='t-owned') {
        changeTactic(t,target);
        return;
      }
      if(action==='t-trained'){
        if(!ownsTactic(t.name)||!tacticTrainingRequired(t.name)||!confirm(t.name+'의 인게임 훈련이 100% 완료됐습니까?'))return;
        change(()=>{userInventory().tactics[Army.key(t.name)]={...row,trainingProgress:100,count:row.count||t.equip_limit||null};armyProposal=null;});
        return;
      }
      change(()=>{
        if (action==='t-rubbing') {
          const amount=target.value===''?null:target.valueAsNumber;
          if(amount===null)delete row.rubbingCount;
          else if(Number.isSafeInteger(amount)&&amount>=0){row.rubbingCount=amount;row.rubbing=amount>0;}
        } else if (action==='t-plus') row.count=Math.min(t.equip_limit,Math.max(used,(row.count ?? 0)+1));
        else if (action==='t-minus') row.count=Math.max(used,1,row.count-1);
        else if (action==='t-level'&&!tacticTrainingRequired(t.name)) row.level=target.value ? Number(target.value) : null;
        userInventory().tactics[Army.key(t.name)]=row;
      });
    };
    grid.onclick = event => {
      const target=event.target.closest('button[data-v4]');
      if (target) void withStateWrite(()=>edit(target));
    };
    grid.onchange = ({target})=>void withStateWrite(()=>edit(target)).then(ok=>{
      if (ok===false&&target.isConnected) renderTactics();
    });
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
    el('header-general-count').textContent=generals.length+'종';
    el('header-trial-count').textContent=`${activeTrials().length}종`;
    el('header-tactic-count').textContent=owned.length+'종';
    el('v4-tactic-summary').textContent=`보유 ${owned.length}종 · 확인된 장착 수량 ${count}개 · 사용 중 ${used}개 · 확인된 미사용 ${unused}개 · 수량 미확인 ${owned.length-known.length}종`;
  }
  return {general,shields,ownedButton,tactic,bindGenerals,bindTactics,header,generalSummary,change,refresh,entry,setGeneral,setTactic,tacticRow,copyId,cap};
})();
