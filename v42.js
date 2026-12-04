'use strict';
const V42 = {
  team:0,
  recommendations:[],
  renderHeader(generals,trials) {
    const specials=['SP노식','40주년 여포'].filter(name=>generals.some(g=>g.name===name));
    const names=[...new Set([...trials,...specials])];
    const strip=document.getElementById('v42-special');
    strip.replaceChildren();
    for(const name of names) {
      if(name===names[0]||name===specials[0]) {
        const tag=document.createElement('small');
        tag.textContent=name===specials[0]?'특별':'체험 장수';
        strip.append(tag);
      }
      const button=document.createElement('button');
      button.textContent=name;
      if(specials.includes(name))button.dataset.special="";
      button.onclick=()=>this.detail(generals.find(g=>g.name===name));
      strip.append(button);
    }
  },
  detail(g) {
    if(!g)return;
    const dialog=document.getElementById('v42-detail');
    dialog.querySelector('h2').textContent=g.name;
    const body=dialog.querySelector('[data-detail-body]');
    const stats=Object.entries(g.stats??g.stat_snapshot?.values??{}).filter(([,value])=>value!=null);
    const tactics=[['고유',g.unique_tactic_id],['전승',g.inherit_tactic_id]];
    body.innerHTML=`<p>${esc(g.faction??'미확인')} · COST ${esc(g.cost??'미확인')}</p>
      <p>능력치 · ${stats.map(([name,value])=>esc(name+' '+value)).join(' / ')||'미확인'}</p>
      <p>적성 · ${TROOPS.map(t=>esc(t+' '+(g.aptitude?.[t]??'미확인'))).join(' / ')}</p>
      ${tactics.map(([group,id])=>{const t=tacticById.get(id);
        return `<section><h3>${group} · ${esc(t?.name??'미확인')} ${esc(t?.rank??'')}</h3><p>${esc(t?.summary??'효과 미확인')}</p>
          <p>발동 ${Number.isFinite(t?.activation_pct)?t.activation_pct+'%':'미확인'} · 출처 ${esc(t?.sources?.join('·')||t?.source_files?.join('·')||'미확인')}</p></section>`;
      }).join('')}`;
    dialog.showModal();
  },
  pick(button,ctx) {
    const select=button.nextElementSibling;
    if(select.disabled)return;
    const form=button.closest('form');
    const dialog=document.getElementById('v42-detail');
    const field=select.name, general=field.startsWith('g');
    const title=dialog.querySelector('h2'), body=dialog.querySelector('[data-detail-body]');
    title.textContent=general?'장수 검색':'전법 검색';
    body.innerHTML='<input type="search" placeholder="이름 또는 전승 출처" aria-label="슬롯 검색"><div data-pick-list></div>';
    const input=body.querySelector('input'), list=body.querySelector('[data-pick-list]');
    const draw=()=>{
      const query=Army.key(input.value);
      const allowed=new Map([...select.options].filter(o=>!o.disabled).map(o=>[Army.key(o.value),o.value]));
      const records=[...(general?ctx.generals:ctx.tactics).values()].filter(item=>[item.name,...(item.sources??[])].some(n=>Army.key(n).includes(query)));
      list.replaceChildren();
      const clear=document.createElement('button');clear.type='button';clear.textContent='선택 해제';
      const choose=value=>{
        if(currentTeams()[Number(form.dataset.team)].locked)return;
        select.value=value;button.textContent=value||(general?'장수 검색':'전법 검색');
        if(!general&&form.elements.namedItem('l'+field.slice(1)))form.elements.namedItem('l'+field.slice(1)).value='';
        select.dispatchEvent(new Event('change',{bubbles:true}));dialog.close();
      };
      clear.onclick=()=>choose('');list.append(clear);
      records.sort((a,b)=>Number(allowed.has(Army.key(b.name)))-Number(allowed.has(Army.key(a.name))));
      for(const item of records.slice(0,20)){
        const result=document.createElement('button');result.type='button';
        const key=Army.key(item.name), owned=(general?ctx.ownedG:ctx.ownedT).has(key);
        result.textContent=[item.name,item.rank,(item.sources??[]).join('·'),!general&&tacticTrainingRequired(item.name)?'훈련 필요':owned?'보유':'미보유'].filter(Boolean).join(' · ');
        result.disabled=!allowed.has(key);result.onclick=()=>choose(allowed.get(key));list.append(result);
      }
    };
    input.oninput=draw;draw();dialog.showModal();input.focus();
  },
  assess(draft,ctx,teams) {
    const next=teams.map(t=>t.index===draft.index?draft:t);
    const errors=Army.validate(next,ctx,teams.filter(t=>t.locked),false);
    if(errors.length)return errors;
    const {match,styles,filled}=DeckEvaluation.evaluate(draft,ctx,getAllDecks());
    return `${match?'연구 덱 '+match.name:'자체 연구형 · 자료 부족'} · 전법 ${filled}/6 · COST ${costLabel(draft.members,ctx)}${styles.length?' · '+styles.map(([name])=>name).join(' / '):''}`;
  },
  adopt(index,ctx,teams,targetIndex) {
    const recommended=this.recommendations[index];
    const target=teams.find(t=>t.index===Number(targetIndex)&&!t.locked);
    if(!recommended||!target) return armyMessage('저장할 수 있는 대상 군을 선택하세요.');
    if(target.members.length&&!confirm(teamNumber(target.index)+'의 기존 편성을 교체할까요?'))return;
    const draft={...structuredClone(recommended),index:target.index};
    const next=teams.map(t=>t.index===target.index?draft:t);
    const errors=Army.validate(next,ctx,teams.filter(t=>t.locked),false);
    if(errors.length)return armyMessage(errors);
    if(!V4Inventory.change(()=>{state.armies=next;}))return;
    this.team=target.index;
    switchTab('db');
  },
  transfer(g) {
    const t=tacticById.get(g.inherit_tactic_id);
    if(!t||!g.inherit||t.category!=='inherit'||!t.source_general_ids?.includes(g.id))return null;
    return t;
  }
};
