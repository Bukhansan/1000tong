'use strict';

const LocalOCR = (() => {
  const el = id => document.getElementById(id);
  const base = new URL('./ocr_vendor/',document.baseURI);
  const path = name => new URL(name,base).href;
  const files = [];
  const kinds = {'general-list':'보유 장수 목록','general-detail':'보유 장수 상세','tactic-list':'보유 전법 목록','tactic-detail':'전법 상세'};
  let worker, generation=0, running=false, detailProgress=0, undo, engine;
  const generalKind = kind => kind.startsWith('general');
  const docRows = kind => generalKind(kind)
    ? (catalog?.generals ?? []).filter(g=>serverStatus(g.name)!=='unavailable')
    : kind==='tactic-detail' ? [...(catalog?.inherit_tactics ?? []),...(catalog?.unique_tactics ?? [])]
      : (catalog?.inherit_tactics ?? []).filter(t=>t.s1_available!==false);
  const clean = name => String(name).normalize('NFKC').replace(/\s/g,'').toLowerCase();
  const number = (value,min,max) => value!=='' && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value)>=min && Number(value)<=max ? Number(value) : null;
  const sameToken = (line,name) => {
    const spaced = [...clean(name)].map(c=>c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s*');
    return new RegExp('(?:^|[^가-힣a-z])'+spaced+'(?=$|[^가-힣a-z])','i').test(line.normalize('NFKC'));
  };
  function rowFor(matches, meta={}, marker='') {
    return {id:matches.length===1?matches[0].id:'', include:false, level:meta.level ?? '',rank:meta.rank ?? '',awake:meta.awake ?? '',
      count:meta.count ?? '',status:meta.status ?? '',copy:'',note:marker, observation:meta.observation ?? ''};
  }
  function parse(raw, kind, regions={}) {
    const rows=docRows(kind);
    const exact = (line, candidates=rows) => candidates.filter(t=>sameToken(line,t.name) || sameToken(line,t.name==='의심소열'?'의심소일':t.name));
    if (kind==='general-detail') {
      const linked = new Set((catalog.unique_tactics ?? []).filter(t=>exact(regions.signature ?? '',[t]).length).map(t=>t.id));
      const identified = rows.filter(g=>linked.has(g.unique_tactic_id));
      const byName = exact(regions.name?.replace(/\n/g,' ').trim() ?? '');
      const candidates=identified.length===1 ? identified : byName;
      const level=number((regions.level ?? '').match(/\bL[vVyY]\.?\s*(\d{1,2})(?!\d)/i)?.[1] ?? '',1,50);
      return candidates.length ? [rowFor(candidates,{level},identified.length===1 ? '고유 전법과 기준 DB를 대조함' : '세로 이름 후보 · 장수 유형을 확인하세요')] : [];
    }
    if (kind==='tactic-detail') {
      const fromTitle=exact(regions.title ?? '');
      const possible=fromTitle.length ? fromTitle : rows.filter(t=>raw.split(/\n/).some(line=>clean(line.replace(/^[,.·•:]+/,'').trim())===clean(t.name)));
      const distinct=[...new Map(possible.map(t=>[t.id,t])).values()];
      return distinct.length ? [rowFor(distinct,{},'게임 설명은 관리자 검증 후보로만 내보낼 수 있습니다.')] : [];
    }
    const results=[];
    for (const line of raw.split(/\n/).map(s=>s.trim()).filter(Boolean)) {
      const matches = exact(line).sort((a,b)=>clean(b.name).length-clean(a.name).length);
      const kept = matches.filter(t=>!matches.some(u=>u!==t && clean(u.name).includes(clean(t.name)) && clean(u.name)!==clean(t.name)));
      for (const t of kept) {
        const only=kept.length===1;
        const levelMatch=line.match(generalKind(kind)?/^(?:Lv\.?\s*(\d{1,2})|(\d{2}))\s+(?=[가-힣])/i:/\bLv\.?\s*(\d{1,2})(?!\d)/i);
        const level=only ? number(levelMatch?.[1] ?? levelMatch?.[2] ?? '',1,generalKind(kind)?50:10) : null;
        const rank=only&&generalKind(kind) ? number(line.match(/(?:^|\s)([0-5])\s*진급(?:$|\s)/)?.[1] ?? '',0,V4Inventory.cap(t) ?? -1) : null;
        const awake=only&&generalKind(kind) ? (/미각성/.test(line)?'false':/각성\s*완료/.test(line)?'true':'') : '';
        const countMatch=line.match(generalKind(kind) ? /(?:실보유|보유\s*수량)\s*[:：]?\s*(\d+)\s*장/ : /(?:장착\s*가능\s*(?:수량|수))\s*[:：]?\s*(\d+)/);
        const count=only ? number(countMatch?.[1] ?? '',1,generalKind(kind)?Number.MAX_SAFE_INTEGER:(t.equip_limit ?? 0)) : null;
        const status=only&&generalKind(kind) ? (/체험/.test(line)?'체험':/등용/.test(line)?'등용':'') : '';
        const variant = generalKind(kind) && rows.some(other=>other.id!==t.id && clean(other.name).endsWith(clean(t.name)));
        results.push(rowFor(variant ? [] : [t],{level,rank,awake,status,count,observation:line},variant ? t.name+' · 일반/SP/40주년 카드 확인' : '기준 DB 명칭과 일치'));
      }
    }
    return results;
  }
  function canvas(image, box=[0,0,1,1], zoom=1) {
    const [x,y,w,h]=box.map((v,i)=>v*(i%2?image.height:image.width));
    const scale=Math.min(zoom,1900/Math.max(w,h));
    const output=document.createElement('canvas');
    output.width=Math.max(1,Math.round(w*scale));
    output.height=Math.max(1,Math.round(h*scale));
    const ctx=output.getContext('2d');
    ctx.filter='grayscale(1) contrast(1.28)';
    ctx.drawImage(image,x,y,w,h,0,0,output.width,output.height);
    return output;
  }
  const stopWorker = () => {
    const previous=worker;
    worker=null;
    return previous?.terminate();
  };
  async function loadEngine() {
    if (window.Tesseract) return;
    engine ??= new Promise((resolve,reject)=>{
      const s=document.createElement('script');
      s.src=path('tesseract.min.js');
      s.onload=resolve;
      s.onerror=()=>{engine=null;s.remove();reject(new Error('OCR 엔진 파일을 불러오지 못했습니다.'));};
      document.head.append(s);
    });
    await engine;
  }
  async function recognize(image, kind, cycle) {
    async function read(box,zoom,psm) {
      if (cycle!==generation) throw new Error('취소됨');
      await worker.setParameters({tessedit_pageseg_mode:String(psm)});
      const crop=canvas(image,box,zoom);
      try {return (await worker.recognize(crop)).data.text;} finally {crop.width=1;crop.height=1;}
    }
    if (kind==='general-detail') {
      const signature=await read([.480,.615,.192,.059],3,7);
      const level=await read([.464,.177,.235,.09],2.9,7);
      return {raw:[signature,level].join('\n'),regions:{signature,level}};
    }
    if (kind==='tactic-detail') {
      const title=await read([.087,.075,.158,.072],3,7);
      const raw=await read(undefined,1.4,11);
      return {raw,regions:{title}};
    }
    return {raw:await read(kind==='general-list'?[.141,.097,.718,.81]:undefined,1.85,11),regions:{}};
  }
  function validHash(value) {return /^[a-f0-9]{64}$/.test(value);}
  async function addFiles(list) {
    if (running || !list.length) return;
    const kind=el('ocr-kind').value;
    running=true;
    const cycle=++generation;
    controls();
    try {
      for (const file of list) {
        if (cycle!==generation) break;
        const row={file,kind,status:'pending',rows:[],raw:''};
        try {
          const bytes=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
          row.hash=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
          if (cycle!==generation) break;
          if (files.some(x=>x.hash===row.hash) || state.ocrHashes?.includes(row.hash)) row.status='duplicate';
        } catch {row.status='failed';row.error='파일을 읽을 수 없습니다.';}
        files.push(row);
      }
    } finally {
      if (cycle===generation) {running=false;draw();message('첨부 목록을 확인하고 인식을 시작하세요.');}
    }
  }
  function message(text) {el('ocr-progress').textContent=text;}
  function controls() {
    const ready=files.some(f=>f.status==='pending');
    el('ocr-run').disabled=running||!ready||!catalog;
    el('ocr-retry').disabled=running||!files.some(f=>f.status==='failed'&&validHash(f.hash));
    el('ocr-cancel').disabled=!running;
    el('ocr-clear').disabled=running;
    el('member-screenshot').disabled=running;
    el('ocr-kind').disabled=running;
    el('ocr-commit').disabled=running||!files.some(f=>f.status==='done'&&f.kind!=='tactic-detail'&&f.rows.some(r=>r.include&&r.id));
    el('ocr-undo').disabled=running||!undo;
    el('ocr-meter').max=Math.max(1,files.length);
    el('ocr-meter').value=files.filter(f=>['done','committed','duplicate','failed'].includes(f.status)).length+detailProgress;
  }
  async function run(retry) {
    if (running || !catalog) return;
    const queue=files.filter(f=>retry ? f.status==='failed'&&validHash(f.hash) : f.status==='pending');
    if (!queue.length) return;
    running=true;
    const cycle=++generation;
    let current;
    controls();
    try {
      message('OCR 엔진 및 한국어 모델 준비 중…');
      await loadEngine();
      if (cycle!==generation) return;
      const session=await Tesseract.createWorker('kor+eng',1,{
        workerPath:path('worker.min.js'),corePath:path('tesseract-core-lstm.wasm.js'),langPath:base.href,
        workerBlobURL:false,logger:event=>{
          if (cycle!==generation || !current || event.status!=='recognizing text') return;
          detailProgress=(event.progress ?? 0)*.95;
          message(`${current.file.name} · 문자 인식 ${Math.round((event.progress ?? 0)*100)}%`);
          controls();
        },
        errorHandler:error=>console.error('OCR Worker',error)
      });
      if (cycle!==generation) {await session.terminate();return;}
      worker=session;
      for (const f of queue) {
        if (cycle!==generation) break;
        current=f;
        f.status='reading';
        detailProgress=0;
        message(`${f.file.name} · 이미지 준비 중…`);
        draw();
        let bitmap;
        try {
          bitmap=await createImageBitmap(f.file);
          if (bitmap.width*bitmap.height>24000000) throw new Error('이미지가 너무 큽니다. 2,400만 픽셀 이하 이미지로 다시 첨부하세요.');
          const result=await recognize(bitmap,f.kind,cycle);
          if (cycle!==generation) return;
          f.raw=result.raw;
          if (f.kind==='tactic-list' && /전승\s*(?:소모|비용|후)/.test(f.raw) && /훈련\s*조건/.test(f.raw)) {
            f.kind='tactic-detail';
            f.redirected=true;
          }
          f.rows=parse(result.raw,f.kind,result.regions);
          if (!f.rows.length) f.rows.push(rowFor([],{},'인식 실패 · 기준 DB에서 직접 선택하세요.'));
          f.status='done';
        } catch (error) {
          if (cycle!==generation) return;
          f.status='failed';
          f.error=error.message || '이미지 처리 실패';
        } finally {bitmap?.close();}
        detailProgress=0;
        draw();
      }
      if (cycle===generation) message('분석한 후보를 이미지와 대조한 뒤 등록할 행을 선택하세요.');
    } catch (error) {
      if (cycle===generation) message('OCR을 시작하지 못했습니다. 엔진과 언어 파일 경로를 확인하고 다시 시도하세요. '+error.message);
    } finally {
      if (cycle===generation) {
        await stopWorker();
        running=false;
        detailProgress=0;
        draw();
      }
    }
  }
  function cancel() {
    generation++;
    running=false;
    detailProgress=0;
    for (const f of files) if (f.status==='reading') f.status='pending';
    void stopWorker();
    draw();
    message('인식을 취소했습니다. 완료된 후보는 남아 있습니다.');
  }
  const aliases = (kind,id) => docRows(kind).find(t=>t.id===id);
  const already = (kind,item) => generalKind(kind)
    ? state.ownedGenerals.includes(item.name) || activeTrials().includes(item.name)
    : ownsTactic(item.name);
  function label(f,r,item,counts) {
    if (!item) return r.note || '인식 불확실';
    if (f.kind==='tactic-detail') return '관리자 검증 후보';
    if (counts.get(item.id)>1) return '중복 가능성 · 기존 카드와 대조';
    return already(f.kind,item) ? '기존 등록 정보 · 변경 값 확인' : '신규 보유 후보 · 실제 보유 확인';
  }
  const field = (name,label,value,min,max) =>
    `<label>${label} <input data-field="${name}" type="number" min="${min}" max="${max}" step="1" value="${esc(value)}" placeholder="유지"></label>`;
  function review(f,r,counts) {
    const item=aliases(f.kind,r.id), isGeneral=generalKind(f.kind), evidence=f.kind==='tactic-detail';
    const current=isGeneral&&item ? invEntry(item) : null;
    const tacticCurrent=!isGeneral&&item ? V4Inventory.tacticRow(item) : null;
    const actualLimit=item?.equip_limit;
    const choices=docRows(f.kind).map(t=>option(t.id,t.name+(evidence&&t.sources?.length?' · 전승':'')+(evidence&&t.owner?' · 고유':''),r.id)).join('');
    const optionsList=`<label>${isGeneral?'장수':'전법'} <select data-field="id">${option('','기준 DB에서 선택',r.id)}${choices}</select></label>`;
    return `<div class="ocr-row">
      <div class="v4-row">${optionsList}<strong>${esc(label(f,r,item,counts))}</strong>
      ${item ? `<span>${esc(isGeneral?[item.variant,item.faction,item.stars?item.stars+'성':''].filter(Boolean).join(' · '):item.rank ?? '등급 미확인')}</span>` : ''}</div>
      ${r.observation?`<p class="lab-note">인식한 줄 ${esc(r.observation)}</p>`:''}
      ${evidence ? '' : `<div class="v4-row">
        ${field('level','레벨',r.level,1,isGeneral?50:10)}
        ${isGeneral ? field('rank','진급',r.rank,0,V4Inventory.cap(item ?? {}) ?? 5) : ''}
        ${isGeneral ? `<label>각성 <select data-field="awake">${option('','유지/미확인',r.awake)}${option('true','완료',r.awake)}${option('false','미각성',r.awake)}</select></label>
        <label>보유 유형 <select data-field="status">${['',...Inventory.statusValues].map(s=>option(s,s||'유지/미확인',r.status)).join('')}</select></label>
        <label>적용 카드 <select data-field="copy">${option('','주력/기존 기록',r.copy)}
        ${(current?.copies??[]).map((c,i)=>option(c.id,'카드 '+(i+1),r.copy)).join('')}
        ${option('new','실제 추가 카드 한 장',r.copy)}</select></label>
        ${field('count','확인한 총 카드 수',r.count,1,Number.MAX_SAFE_INTEGER)}
        <span class="lab-note">기존 수량 ${current?.copies?.length ?? '미확인'}</span>`
        : `${actualLimit ? field('count','확인한 장착 수량',r.count,1,actualLimit) : '<span>장착 상한 미확인</span>'}
        <span class="lab-note">기존 수량 ${tacticCurrent?.count ?? '미확인'}${item?' · 편성 사용 '+tacticAssignments(item.name).length:''}</span>`}
        </div><label class="v4-row"><input data-field="include" type="checkbox" ${r.include?'checked':''}>실제 보유 확인 · 이 행 등록</label>`}
    </div>`;
  }
  function draw() {
    const root=el('ocr-files');
    const counts=new Map();
    for (const f of files) if (f.status==='done') for (const r of f.rows) if (r.id) counts.set(r.id,(counts.get(r.id)??0)+1);
    root.querySelectorAll('img[data-url]').forEach(img=>URL.revokeObjectURL(img.dataset.url));
    root.innerHTML=files.map((f,i)=>`<article class="ocr-file" data-file="${i}">
      <strong>${esc(f.file.name)}</strong> · ${kinds[f.kind]} · ${({pending:'대기',duplicate:'동일 이미지',reading:'인식 중',done:'검토 대기',committed:'등록 완료',failed:'실패'})[f.status]}
      ${f.redirected?'<p>전승 상세 화면으로 감지했습니다. 검증 후보로만 사용할 수 있습니다.</p>':''}
      ${f.error&&f.status==='failed'?`<p>${esc(f.error)}</p>`:''}
      ${f.status==='done'?`<details data-preview><summary>원본 이미지와 OCR 문자 보기</summary><img alt="첨부 스크린샷"><pre>${esc(f.raw || '인식된 문자 없음')}</pre></details>
       <div class="ocr-review">${f.rows.map(r=>review(f,r,counts)).join('')}</div>
       <button class="army-btn" data-add-row>후보 직접 추가</button>
       ${f.kind==='tactic-detail'?'<button class="army-btn" data-evidence>검증 후보 JSON 저장</button>':''}`:''}
    </article>`).join('');
    controls();
  }
  function apply(f,r) {
    const item=aliases(f.kind,r.id);
    if (!item || f.kind==='tactic-detail') throw new Error('기준 DB에서 등록할 항목을 선택하세요.');
    const isGeneral=generalKind(f.kind);
    const level=number(r.level,1,isGeneral?50:10), promoted=number(r.rank,0,isGeneral ? (V4Inventory.cap(item) ?? -1) : -1);
    if (r.level!==''&&level===null || r.rank!==''&&promoted===null) throw new Error(item.name+'의 레벨 또는 진급 범위를 확인하세요.');
    if (!isGeneral) {
      const previous=V4Inventory.tacticRow(item), count=number(r.count,1,item.equip_limit ?? 0);
      if (r.count!=='' && (count===null || count<tacticAssignments(item.name).length)) throw new Error(item.name+'의 장착 수량과 기존 편성을 확인하세요.');
      userInventory().tactics[Army.key(item.name)]={learned:true,count:count ?? (previous.count===0 ? null : previous.count),level:level ?? previous.level};
      V4Inventory.setTactic(item,true);
      return;
    }
    const trialOnly=getAllGenerals().find(g=>g.id===item.id)?.trialOnly;
    const isTrial=r.status==='체험'||trialOnly;
    if (isTrial && !trialCandidates().includes(item.name)) throw new Error(item.name+'은 이 서버의 체험 목록에 없습니다.');
    if (isTrial && (r.copy || r.count!=='' || r.status && r.status!=='체험')) throw new Error('체험 카드는 보유 카드 수량에 추가할 수 없습니다.');
    const saved=V4Inventory.entry(item);
    const row=structuredClone(saved);
    if (isTrial) {
      if (!state.trialGenerals.includes(item.name)) state.trialGenerals.push(item.name);
      if (state.ownedGenerals.includes(item.name)) return;
      row.prior.status='체험';
    } else {
      V4Inventory.setGeneral(item,true);
      if (row.copies?.length===0) row.copies=null;
    }
    if (r.count!=='') {
      const count=number(r.count,1,Number.MAX_SAFE_INTEGER);
      const old=row.copies?.length ?? 0;
      if (count===null || count<old || r.copy==='new') throw new Error(item.name+'의 총 수량 또는 적용 카드를 확인하세요. 기존 카드를 빼려면 카드 화면의 −를 사용하세요.');
      if (count-old>10000) throw new Error('한 번에 저장할 수 없는 수량입니다. 입력한 수량을 확인하세요.');
      (row.copies ??= []);
      while (row.copies.length<count) {
        row.copies.push({id:V4Inventory.copyId(),...Inventory.card(row.copies.length?{}:row.prior)});
        row.main ??= row.copies[0].id;
      }
    }
    let card=isTrial ? row.prior : Inventory.main(row);
    if (r.copy==='new') {
      if (!window.confirm(item.name+'의 동일 사진 중복이 아닌 실제 추가 카드 한 장을 등록할까요?')) throw new Error('추가 카드 확인이 취소되었습니다.');
      const newCard={id:V4Inventory.copyId(),...Inventory.card(row.copies?.length?{}:row.prior)};
      (row.copies ??= []).push(newCard);
      row.main ??= newCard.id;
      card=newCard;
    } else if (r.copy) {
      card=row.copies?.find(c=>c.id===r.copy);
      if (!card) throw new Error(item.name+'의 선택한 카드가 삭제되었습니다.');
    }
    if (level!==null) card.level=level;
    if (promoted!==null) card.promoted=promoted;
    if (r.awake!=='') card.awakened=r.awake==='true';
    if (r.status) card.status=r.status;
    userInventory().cards[item.id]=row;
  }
  const tracked = () => ({inventory:state.inventory,ownedGenerals:state.ownedGenerals,ownedTactics:state.ownedTactics,trialGenerals:state.trialGenerals,ocrHashes:state.ocrHashes ?? []});
  function commit() {
    if (running) return;
    const before=structuredClone(tracked()), selected=[];
    const targets=new Set();
    try {
      for (const f of files) {
        if (f.status!=='done' || f.kind==='tactic-detail') continue;
        for (const r of f.rows) {
          if (!r.include) continue;
          const key=r.id+'|'+r.copy;
          if (r.copy!=='new'&&targets.has(key)) throw new Error('같은 카드 또는 전법이 여러 행에서 선택됐습니다. 한 행만 선택하거나 실제 추가 카드를 지정하세요.');
          targets.add(key);
          apply(f,r);
          selected.push({f,r});
        }
      }
      if (!selected.length) return;
      const hashes=selected.map(({f})=>f.hash).filter(validHash);
      state.ocrHashes=[...new Set([...before.ocrHashes,...hashes])].slice(-500);
      if (!saveState()) throw new Error('브라우저에 저장할 수 없습니다.');
      undo={before,after:JSON.stringify(tracked()),selected};
      for (const {f,r} of selected) {
        r.include=false;
        const index=f.rows.indexOf(r);
        f.rows.splice(index,1);
        if (!f.rows.length) f.status='committed';
      }
      V4Inventory.refresh();
      draw();
      message(`${selected.length}개 행을 등록했습니다. 현재 세션에서 직전 등록을 취소할 수 있습니다.`);
    } catch (error) {
      Object.assign(state,before);
      message(error.message);
    }
  }
  function revert() {
    if (!undo || running) return;
    if (JSON.stringify(tracked())!==undo.after) {
      message('등록 이후 보유 데이터가 변경되었습니다. 해당 카드를 직접 수정하거나 개인 백업을 복원하세요.');
      return;
    }
    const snapshot=structuredClone(tracked());
    Object.assign(state,undo.before);
    if (!saveState()) {Object.assign(state,snapshot);message('취소 결과를 저장하지 못했습니다.');return;}
    for (const {f,r} of undo.selected) {
      f.rows.push(r);
      f.status='done';
    }
    undo=null;
    V4Inventory.refresh();
    draw();
    message('직전 OCR 등록을 취소했습니다.');
  }
  function evidence(f) {
    const payload={kind:'관리자 검증 후보',name:f.file.name,sha256:f.hash,text:f.raw,
      candidates:f.rows.flatMap(r=>{const t=aliases(f.kind,r.id);return t?[{id:t.id,name:t.name}]:[];})};
    const url=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}));
    const link=document.createElement('a');
    link.href=url;link.download='전법_검증후보.json';link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function bind() {
    const drop=el('ocr-drop'), root=el('ocr-files');
    el('member-screenshot').onchange=e=>{void addFiles([...e.target.files]);e.target.value='';};
    drop.ondragover=e=>{e.preventDefault();drop.dataset.drag='';};
    drop.ondragleave=()=>delete drop.dataset.drag;
    drop.ondrop=e=>{e.preventDefault();delete drop.dataset.drag;void addFiles([...e.dataTransfer.files]);};
    el('ocr-run').onclick=()=>void run(false);
    el('ocr-retry').onclick=()=>void run(true);
    el('ocr-cancel').onclick=cancel;
    el('ocr-clear').onclick=()=>{files.length=0;draw();message('첨부 목록을 비웠습니다.');};
    el('ocr-commit').onclick=commit;
    el('ocr-undo').onclick=revert;
    root.addEventListener('toggle',e=>{
      if (!e.target.matches('[data-preview]')||!e.target.open) return;
      const img=e.target.querySelector('img');
      if (!img.dataset.url) img.src=img.dataset.url=URL.createObjectURL(files[Number(e.target.closest('[data-file]').dataset.file)].file);
    },true);
    root.onchange=e=>{
      const f=files[Number(e.target.closest('[data-file]')?.dataset.file)];
      const row=e.target.closest('.ocr-row');
      if (!f || !row || !e.target.dataset.field) return;
      const r=f.rows[[...row.parentElement.children].indexOf(row)], key=e.target.dataset.field;
      r[key]=key==='include' ? e.target.checked : e.target.value;
      if (key==='id') {r.copy='';r.include=false;draw();}
      controls();
    };
    root.onclick=e=>{
      const f=files[Number(e.target.closest('[data-file]')?.dataset.file)];
      if (!f) return;
      if (e.target.matches('[data-evidence]')) evidence(f);
      if (e.target.matches('[data-add-row]')) {f.rows.push(rowFor([],{},'수동 추가'));draw();}
    };
  }
  window.addEventListener('DOMContentLoaded',bind);
  window.addEventListener('lab-catalog-ready',controls);
  return {parse};
})();
