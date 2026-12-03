'use strict';

const LocalOCR = (() => {
  const el = id => document.getElementById(id);
  const base = new URL('./ocr_vendor/',document.baseURI);
  const path = name => new URL(name,base).href;
  const files = [];
  const kinds = {'general-list':'보유 장수 목록','general-detail':'보유 장수 상세','tactic-list':'보유 전법 목록','tactic-detail':'전법 상세'};
  let worker, generation=0, running=false, detailProgress=0, undo, engine, activity;
  const generalKind = kind => kind.startsWith('general');
  const docRows = kind => generalKind(kind)
    ? (catalog?.generals ?? []).filter(g=>serverStatus(g.name)!=='unavailable')
    : kind==='tactic-detail' ? [...(catalog?.inherit_tactics ?? []),...(catalog?.unique_tactics ?? [])]
      : (catalog?.inherit_tactics ?? []).filter(t=>t.s1_available!==false);
  const clean = name => String(name).normalize('NFKC').replace(/\s/g,'').toLowerCase();
  const number = (value,min,max) => value!=='' && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value)>=min && Number(value)<=max ? Number(value) : null;
  const manual = new Map();
  const timing = {batches:[],images:[]};
  let searchKind='general-list';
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
  const tacticOwnership = text => /미\s*습득|잠금|전승\s*가능|미\s*보유/.test(text) ? 'blocked'
    : /습득\s*완료|보유\s*중|장착\s*중/.test(text) ? 'owned' : 'unknown';
  const tacticEvidence = text => /전법\s*설명|훈련\s*조건|전승\s*(?:소모|비용|출처|후)|전법\s*유형/.test(text);
  const namePatterns=new Map();
  function matches(line, records) {
    const source=line.normalize('NFKC');
    const found=records.filter(record=>{
      let pattern=namePatterns.get(record.name);
      if (!pattern) {
        const token=[...clean(record.name)].map(c=>c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s*');
        pattern=new RegExp('(?:^|[^가-힣a-z])'+token+'(?=$|[^가-힣a-z])','i');
        namePatterns.set(record.name,pattern);
      }
      return pattern.test(source);
    });
    return found.filter(row=>!found.some(other=>other!==row&&clean(other.name).includes(clean(row.name))&&clean(other.name)!==clean(row.name)));
  }
  function proposal(item, options={}) {
    return {id:item?.id ?? '',name:item?.name ?? options.name ?? '이름 미인식',level:'',rank:'',awake:'',count:'',status:'',copy:'',
      include:false,normal:false,...options};
  }
  function parseLines(data,kind,bitmap,layout,meters) {
    const generals=generalKind(kind), records=docRows(kind), found=[];
    const groups=new Map();
    for (const line of data.lines ?? data.text.split(/\n/).map(text=>({text}))) {
      if (layout && line.words?.length) {
        for (const word of line.words) {
          const spot=layout.cell(word.bbox);
          if (!spot.end) continue;
          const key=spot.end+'|'+spot.column;
          const group=groups.get(key) ?? {words:[],spot};
          group.words.push(word);
          groups.set(key,group);
        }
      } else {
        const group={text:line.text, confidence:line.confidence ?? 0};
        groups.set(groups.size,group);
      }
    }
    for (const group of groups.values()) {
      const line=group.words?.map(w=>w.text.trim()).join(' ') ?? group.text;
      const exact=matches(line,records);
      const normalized=line.replace(/[^가-힣\da-zA-Z .]/g,' ').trim();
      if (!exact.length) {
        if (layout && /[가-힣]{2,}/.test(normalized))
          found.push(proposal(null,{name:normalized,reason:'카드 이름 확인',spot:group.spot}));
        continue;
      }
      for (const item of exact) {
        const variants=generals ? records.filter(r=>r.id!==item.id&&clean(r.name).endsWith(clean(item.name))) : [];
        const ownership=generals?'owned':tacticOwnership(line);
        if (ownership==='blocked') continue;
        const compact=clean(line);
        const textConfidence=group.words?.length ? Math.min(...group.words.filter(w=>/[가-힣]/.test(w.text)).map(w=>w.confidence)) : group.confidence;
        const confident=typeof textConfidence==='number' && Number.isFinite(textConfidence) && textConfidence>=72;
        const nameLabel=compact.replace(/^[^가-힣]+/,'').replace(/[^가-힣]+$/,'');
        const exactLine=generals ? nameLabel===clean(item.name)&&Boolean(group.spot)
          : exact.length===1&&ownership==='owned';
        const rankStarted=performance.now();
        const rank=generals&&group.spot?OCRLayout.iconRank(bitmap,group.spot,item.stars):null;
        meters.icons=(meters.icons ?? 0)+performance.now()-rankStarted;
        found.push(proposal(item,{
          id:variants.length?'':item.id,choices:variants.length?[item,...variants]:null,
          normal:!variants.length&&confident&&exactLine&&ownership==='owned',
          reason:variants.length?'일반·SP·40주년 구분 필요':ownership==='unknown'?'실제 습득 여부 확인 필요':'이름 인식 확인', ownership,
          observation:line, spot:group.spot, rankHint:rank,
          levelHint:(line.match(generals?/^\s*(\d{1,2})\s+[가-힣]/:/\bLv\.?\s*(\d{1,2})/i)?.[1] ?? '')
        }));
      }
    }
    return found;
  }
  async function read(session, image, mode, meter) {
    const start=performance.now();
    try {await session.setParameters({tessedit_pageseg_mode:String(mode)});return (await session.recognize(image)).data;}
    finally {meter.text=(meter.text ?? 0)+performance.now()-start;image.width=1;image.height=1;}
  }
  async function recognize(bitmap, file, cycle, meter) {
    const started=performance.now();
    const forced=file.override;
    const grid=!forced||forced==='general-list'?OCRLayout.grid(bitmap):null;
    meter.classification=performance.now()-started;
    const boxes=(box,zoom,mode)=>read(worker,canvas(bitmap,box,zoom),mode,meter);
    if (grid) {
      const start=performance.now(), layout=OCRLayout.atlas(bitmap,grid);
      meter.preprocess=performance.now()-start;
      const data=await read(worker,layout.canvas,11,meter);
      if (cycle!==generation) return;
      const time=performance.now();
      const rows=parseLines(data,'general-list',bitmap,layout,meter);
      meter.match=performance.now()-time;
      if (rows.some(r=>r.id||r.choices)) {
        const badges=OCRLayout.badges(bitmap,rows.filter(r=>r.id||r.choices));
        if (badges) {
          const badgeStarted=performance.now();
          const result=await read(worker,badges.canvas,11,meter);
          meter.badges=performance.now()-badgeStarted;
          if (cycle!==generation) return;
          for (const word of result.words ?? []) {
            if (word.confidence<65) continue;
            const spec=badges.specFor(word.bbox);
            if (!spec) continue;
            const glyph=clean(word.text).replace(/[^가-힣a-z0-9]/g,'');
            if (spec.type==='awake' && glyph==='각성') spec.row.awakeHint=true;
            if (spec.type==='variant' && /^(sp|40|40th)$/.test(glyph)) {
              const variant=spec.row.choices.find(g=>glyph==='sp'?g.variant==='SP':g.variant==='40주년');
              if (variant) {
                spec.row.id=variant.id;spec.row.name=variant.name;
                spec.row.reason='변형 표식 인식 · 원본 확인';
              }
            }
          }
        }
        return {kind:'general-list',rows,raw:data.text,slots:grid.length*8};
      }
    }
    const start=performance.now();
    const ratio=bitmap.width/bitmap.height;
    if ((!forced||forced==='general-detail') && ratio>1.55&&ratio<2.06) {
      const signature=await boxes([.480,.615,.192,.059],3,7);
      if (cycle!==generation) return;
      const signatures=matches(signature.text,catalog.unique_tactics ?? []);
      const linked=docRows('general-detail').filter(g=>signatures.some(t=>t.id===g.unique_tactic_id));
      if (linked.length===1) {
        if (cycle!==generation) return;
        const level=await boxes([.464,.177,.235,.09],2.5,7);
        return {kind:'general-detail',raw:signature.text+'\n'+level.text,rows:[proposal(linked[0],{
          reason:'상세 화면 · 실제 보유 여부 확인',levelHint:level.text.match(/\bL[vVyY]\.?\s*(\d{1,2})/i)?.[1] ?? ''
        })]};
      }
    }
    if (cycle!==generation) return;
    if ((!forced||forced==='tactic-detail') && ratio>1.30&&ratio<2.25) {
      const panel=await boxes([.046,.064,.81,.30],1.55,11);
      if (cycle!==generation) return;
      if (forced==='tactic-detail'||/훈련\s*조건|전승\s*출처|전법\s*(?:유형|등급|전승)/.test(panel.text)) {
        const title=await boxes([.065,.075,.204,.138],3.0,11);
        if (cycle!==generation) return;
        const records=docRows('tactic-detail');
        const exact=matches(title.text,records);
        const rows=(exact.length?exact:panel.text.split(/\n/).flatMap(l=>records.filter(t=>clean(t.name)===clean(l)))).map(t=>proposal(t));
        return {kind:'tactic-detail',raw:panel.text,rows};
      }
    }
    const preprocess=performance.now();
    const cropped=canvas(bitmap,forced==='general-list'?[.141,.097,.718,.81]:undefined,Math.min(1.6,1350/bitmap.width));
    meter.preprocess=(meter.preprocess ?? 0)+performance.now()-preprocess;
    let data=await read(worker,cropped,11,meter);
    const lookedLikeTactics=matches(data.text,docRows('tactic-list')).length>=2
      && matches(data.text,docRows('general-list')).length===0;
    if (cycle!==generation) return;
    if ((!forced||forced==='tactic-list') && lookedLikeTactics && !tacticEvidence(data.text)) {
      data=await boxes(undefined,1.3,6);
    }
    if (cycle!==generation) return;
    const time=performance.now();
    let kind=forced ?? '';
    if (tacticEvidence(data.text)) kind='tactic-detail';
    else if (!kind && (lookedLikeTactics||/보유\s*전법|습득\s*완료|미\s*습득|잠금/.test(data.text))&&matches(data.text,docRows('tactic-list')).length)
      kind='tactic-list';
    else if (!kind && /출전\s*중|임명\s*중/.test(data.text)) kind='general-list';
    let rows=[];
    if (kind==='tactic-detail') {
      const records=docRows(kind);
      rows=data.text.split(/\n/).map(line=>line.replace(/^[,.·•:\s]+/,'').trim()).flatMap(line=>
        records.filter(t=>clean(t.name)===clean(line))).map(t=>proposal(t));
    } else if (kind) rows=parseLines(data,kind,bitmap,null,meter);
    meter.match=performance.now()-time;
    return {kind:kind||'unsupported',rows,raw:data.text};
  }
  const validHash = value => /^[a-f0-9]{64}$/.test(value);
  function message(text) {el('ocr-message').textContent=text;}
  const details = () => files.filter(f=>f.status==='done'&&f.kind==='tactic-detail');
  const existing = (kind,item) => generalKind(kind)
    ? state.ownedGenerals.includes(item.name)||activeTrials().includes(item.name) : ownsTactic(item.name);
  const aliases = (kind,id) => docRows(kind).find(r=>r.id===id);
  function table() {
    const accurate=new Map(), uncertain=[], accepted=new Map();
    const occurrences=new Map();
    let repeated=0;
    for (const f of files) {
      if (f.status!=='done'|| f.kind==='tactic-detail'||f.kind==='unsupported') continue;
      for (const r of f.rows) {
        if (r.id) occurrences.set(r.id,[...(occurrences.get(r.id)??[]),f.index]);
        if (r.normal && r.id) {
          if (accurate.has(r.id)) repeated++;
          else accurate.set(r.id,{f,r});
        } else uncertain.push({f,r});
      }
    }
    for (const item of accurate.values()) accepted.set(item.r.id,item);
    for (const item of uncertain) if (item.r.include&&item.r.id) accepted.set(item.r.id,item);
    for (const [id,value] of manual) {
      if (!accepted.has(id)) accepted.set(id,value);
      else repeated++;
    }
    return {accurate,uncertain,accepted,repeated,occurrences};
  }
  function snapshotStats() {
    const rows=table();
    let existingDuplicates=0,newG=0,newT=0,updates=0;
    for (const {f,r} of rows.accepted.values()) {
      const item=aliases(f.kind,r.id);
      if (!item) continue;
      if (existing(f.kind,item)) {
        if (r.rank!==''||r.awake!==''||r.level!==''||r.count!=='') updates++;
        else existingDuplicates++;
      } else if (generalKind(f.kind)) newG++;
      else newT++;
    }
    return {...rows,existingDuplicates,newG,newT,updates};
  }
  function controls() {
    const finished=files.filter(f=>['done','committed','duplicate','failed'].includes(f.status)).length;
    const pct=files.length?Math.min(100,Math.floor(100*(finished+detailProgress)/files.length)):0;
    el('ocr-filecount').textContent=files.length?`${files.length}장 첨부 · ${pct}%`:'사진은 외부 서버로 전송되지 않습니다.';
    el('ocr-done').textContent=`${finished}/${files.length}장 처리`;
    el('ocr-run').disabled=running||!catalog||!files.some(f=>f.status==='pending');
    el('ocr-retry').hidden=running||!files.some(f=>f.status==='failed'&&validHash(f.hash));
    el('ocr-cancel').hidden=!running;
    el('member-screenshot').disabled=running;
    el('ocr-undo').hidden=running||!undo;
    el('ocr-meter').hidden=!running;
    el('ocr-meter').value=pct/100;
  }
  async function addFiles(list) {
    if (running||!list.length) return;
    running=true;controls();
    const cycle=++generation;
    try {
      for (const file of list) {
        if (cycle!==generation) return;
        const f={file,index:files.length+1,status:'pending',kind:'unsupported',rows:[],raw:''};
        const begin=performance.now();
        try {
          if (file.size>32*1024*1024) throw new Error('32MB 이하 이미지를 사용하세요.');
          const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
          if (cycle!==generation) return;
          f.hash=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
          if (files.some(other=>other.hash===f.hash)) {f.status='duplicate';f.duplicate='이번 첨부와 동일';}
          else if (state.ocrHashes?.includes(f.hash)) {f.status='duplicate';f.duplicate='이미 등록된 이미지';}
        } catch(error) {f.status='failed';f.error=error.message;}
        timing.images.push({number:f.index,hash:performance.now()-begin});
        files.push(f);
      }
    } finally {if (cycle===generation) {running=false;draw();}}
  }
  async function run(retry) {
    if (running||!catalog) return;
    const queue=files.filter(f=>retry?f.status==='failed'&&validHash(f.hash):f.status==='pending');
    if (!queue.length) return;
    running=true;
    const cycle=++generation, batch={images:queue.length,reused:Boolean(worker)}, begin=performance.now();
    timing.batches.push(batch);
    controls();
    try {
      el('ocr-progress').textContent='OCR 엔진 및 언어 모델 준비 중…';
      const scriptStart=performance.now();
      await loadEngine();
      batch.engine=performance.now()-scriptStart;
      if (cycle!==generation) return;
      if (!worker) {
        const start=performance.now();
        const session=await startWorker(batch);
        batch.worker=performance.now()-start;
        if (cycle!==generation) {await session.terminate();return;}
        worker=session;
      }
      for (const f of queue) {
        if (cycle!==generation) return;
        activity={f,cycle};
        f.status='reading';detailProgress=0;
        el('ocr-progress').textContent=`이미지 ${f.index}/${files.length} 처리 중`;
        const meter={number:f.index}, began=performance.now();
        timing.images.push(meter);
        let bitmap;
        try {
          bitmap=await createImageBitmap(f.file);
          meter.decode=performance.now()-began;
          if (cycle!==generation) return;
          if (bitmap.width*bitmap.height>24000000) throw new Error('2,400만 픽셀 이하 이미지를 사용하세요.');
          const result=await recognize(bitmap,f,cycle,meter);
          if (cycle!==generation||!result) return;
          Object.assign(f,result,{status:'done'});
        } catch(error) {
          if (cycle!==generation) return;
          f.status='failed';f.error=error.message||'이미지 처리 실패';
        } finally {bitmap?.close();meter.total=performance.now()-began;}
        detailProgress=0;controls();
      }
      el('ocr-progress').textContent='인식 완료';
    } catch(error) {
      if (cycle===generation) el('ocr-progress').textContent='OCR을 시작할 수 없습니다. ocr_vendor 폴더의 Worker, WASM, 언어 파일과 연결을 확인하세요. '+error.message;
    } finally {
      batch.total=performance.now()-begin;
      if (cycle===generation) {
        activity=null;running=false;detailProgress=0;
        const start=performance.now();draw();batch.render=performance.now()-start;
      }
    }
  }
  async function startWorker(batch) {
    const start=performance.now();
    let timeoutId;
    const initialization=Tesseract.createWorker('kor+eng',1,{
      workerPath:path('worker.min.js'),corePath:path('tesseract-core-lstm.wasm.js'),langPath:base.href,workerBlobURL:false,
      logger:event=>{
        if (event.status!=='recognizing text') batch[event.status]=performance.now()-start;
        if (!activity||activity.cycle!==generation||event.status!=='recognizing text') return;
        detailProgress=(event.progress??0)*.95;controls();
      }
    });
    try {
      return await Promise.race([initialization,new Promise((_,reject)=>{
        timeoutId=setTimeout(()=>reject(new Error('엔진 준비 시간이 초과되었습니다.')),30000);
      })]);
    } catch(error) {
      void initialization.then(session=>session.terminate(),()=>{});
      throw error;
    } finally {clearTimeout(timeoutId);}
  }
  function cancel() {
    generation++;running=false;activity=null;detailProgress=0;
    for (const f of files) if (f.status==='reading') f.status='pending';
    void stopWorker();
    draw();
    el('ocr-progress').textContent='처리 중지 · 완료된 결과를 유지했습니다.';
  }
  function sourceLine(f,spot) {
    return `<details data-preview="${f.index}" ${spot ? `data-column="${spot.column}" data-end="${spot.end}"`:''}><summary>이미지 ${f.index} 원본${spot?' 카드':''}</summary><img alt="검토용 원본 이미지"></details>`;
  }
  function candidate(f,r,i,indexes=[]) {
    const item=aliases(f.kind,r.id), general=generalKind(f.kind);
    return `<div class="candidate" data-candidate="${i}">
      <input type="checkbox" data-select-row aria-label="${esc(item?.name ?? r.name)} 확인" ${r.include?'checked':''}>
      <div><b>${esc(item?.name ?? r.name)}</b> <small>${general?'장수':'전법'} · ${esc(r.reason)}${indexes.filter(n=>n===f.index).length>1?' · 같은 이미지 반복, 수량 확인':indexes.some(n=>n!==f.index)?' · 다른 이미지와 겹침':''}</small>
      ${r.choices?`<select data-choice aria-label="장수 구분"><option value="">정확한 장수 선택</option>${r.choices.map(c=>option(c.id,c.name,r.id)).join('')}</select>`:''}
      <details class="candidate-tools"><summary>수정·원본</summary><label>이름 <input data-name placeholder="기준 DB 이름" value="${esc(item?.name ?? '')}"></label><small data-name-result></small>
        ${r.levelHint?`<label>레벨 <input data-value="level" inputmode="numeric" value="${esc(r.level)}" placeholder="인식 ${esc(r.levelHint)} · 확인 필요"></label>`:''}
        ${general&&r.rankHint!=null?`<label>진급 <input data-value="rank" inputmode="numeric" value="${esc(r.rank)}" placeholder="표식 후보 ${r.rankHint} · 확인 필요"></label>`:''}
        ${general&&r.awakeHint?`<label>각성 <select data-value="awake">${option('','표식 후보 · 확인 필요',r.awake)}${option('true','각성 완료',r.awake)}${option('false','미각성',r.awake)}</select></label>`:''}
        ${general&&r.spot?`<label>확인된 전체 카드 수 <input data-value="count" inputmode="numeric" value="${esc(r.count)}" placeholder="미확인 유지"></label>`:''}
        ${sourceLine(f,r.spot)}</details></div>
    </div>`;
  }
  function draw() {
    const stats=snapshotStats();
    el('ocr-files').querySelectorAll('img[data-url]').forEach(img=>URL.revokeObjectURL(img.dataset.url));
    el('ocr-generals').textContent=[...stats.accurate.values()].filter(({f})=>generalKind(f.kind)).length+'종';
    el('ocr-tactics').textContent=[...stats.accurate.values()].filter(({f})=>!generalKind(f.kind)).length+'종';
    const fileDuplicates=files.filter(f=>f.status==='duplicate');
    el('ocr-duplicates').textContent=`중복 ${fileDuplicates.length+stats.repeated+stats.existingDuplicates}건 자동 제외${fileDuplicates.length?` · 동일 파일 ${fileDuplicates.length}`:''}${stats.repeated?` · 같은 인식 후보 ${stats.repeated}`:''}${stats.existingDuplicates?` · 기존 보유 ${stats.existingDuplicates}`:''}`;
    el('ocr-normal').hidden=!stats.accurate.size;
    if (el('ocr-normal').open) showNormal(stats);
    else el('ocr-normal-items').replaceChildren();
    const problems=files.filter(f=>f.status==='failed'||f.status==='done'&&(f.kind==='unsupported'||(f.kind!=='tactic-detail'&&!f.rows.length)));
    el('ocr-candidate-count').textContent=`인식 후보 확인 · ${stats.uncertain.length+problems.length}건`;
    el('ocr-all').disabled=!stats.uncertain.some(({r})=>r.id&&r.ownership!=='unknown');
    el('ocr-files').innerHTML=stats.uncertain.map(({f,r},i)=>candidate(f,r,i,stats.occurrences.get(r.id))).join('')+
      problems.map(f=>`<div class="candidate"><div><b>이미지 ${f.index}</b><small>${esc(f.error ?? '화면 유형 또는 이름을 판별하지 못했습니다.')}</small>
        ${f.status==='done'?`<select data-kind="${f.index}" aria-label="이미지 ${f.index} 유형"><option value="">화면 유형 직접 선택</option>${Object.entries(kinds).map(([key,label])=>option(key,label,'')).join('')}</select>`:''}
        ${sourceLine(f)}</div></div>`).join('')+
      details().map(f=>`<details><summary>이미지 ${f.index} · 전법 상세 검증 자료</summary><p>${esc(f.rows.map(r=>r.name).join(', ')||'이름 미확인')}</p><button data-evidence="${f.index}">검증 후보 저장</button>${sourceLine(f)}</details>`).join('');
    renderSearch();
    updatePreview(stats);
    controls();
  }
  function updatePreview(stats=snapshotStats()) {
    el('ocr-ready').textContent=`등록 예정 ${stats.newG+stats.newT+stats.updates}종 · 신규 장수 ${stats.newG} · 신규 전법 ${stats.newT} · 갱신 ${stats.updates}`;
    el('ocr-commit').disabled=running||!catalog||!stats.accepted.size;
  }
  function showNormal(stats=table()) {
    el('ocr-normal-items').innerHTML=[...stats.accurate.values()].map(({f,r})=>`<div class="row spread match"><span>${esc(r.name)}</span><button data-demote="${f.index}" data-id="${esc(r.id)}">검토</button></div>`).join('');
  }
  function renderSearch() {
    const query=clean(el('ocr-search').value);
    const records=query?docRows(searchKind).filter(item=>clean(item.name).includes(query)&&!manual.has(item.id)).slice(0,12):[];
    el('ocr-matches').innerHTML=records.map(item=>`<div class="row spread match"><span>${esc(item.name)}</span><button data-add="${esc(item.id)}">+ 추가</button></div>`).join('');
    el('ocr-added-count').textContent=manual.size+'종';
    el('ocr-added').innerHTML=[...manual.values()].map(({r})=>`<span class="chip">${esc(r.name)}<button data-remove="${esc(r.id)}" aria-label="${esc(r.name)} 제거">×</button></span>`).join('');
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
    const stats=snapshotStats();
    if (!stats.accepted.size) return;
    const before=structuredClone(tracked()), selections=[...stats.accepted.values()];
    const successful=[], errors=[];
    let generals=0,tactics=0,updates=0,unchanged=0;
    for (const {f,r} of selections) {
      const previous=structuredClone(tracked());
      try {
        const item=aliases(f.kind,r.id);
        if (!item) throw new Error('기준 DB에서 이름을 확인하세요.');
        const owned=existing(f.kind,item);
        if (!owned||r.rank!==''||r.awake!==''||r.level!==''||r.count!=='') {
          const distinctObservations=files.flatMap(x=>x.rows.filter(y=>y.id===r.id));
          const sameRank=distinctObservations.every(y=>y.rankHint==null||y.rankHint===r.rankHint);
          const observed=(!owned&&r.normal&&r.rankHint!=null&&sameRank) ? {...r,rank:String(r.rankHint)} : r;
          apply(f,observed);
          if (!owned) {if (generalKind(f.kind)) generals++; else tactics++;}
          else updates++;
        } else unchanged++;
        successful.push({f,r});
      } catch(error) {
        Object.assign(state,previous);
        errors.push(r.name+' · '+error.message);
      }
    }
    if (!successful.length) {message('등록 실패 '+errors.length+'건 · '+errors.join(' / '));return;}
    // A partly reviewed image remains eligible after reload until all its rows are resolved.
    const ids=new Set(successful.map(({r})=>r.id));
    const hashes=files.filter(f=>f.status==='done'&&f.rows.length&&f.kind!=='tactic-detail'&&f.rows.every(r=>r.id&&ids.has(r.id))).map(f=>f.hash).filter(validHash);
    state.ocrHashes=[...new Set([...before.ocrHashes,...hashes])].slice(-500);
    if (!saveState()) {Object.assign(state,before);message('등록 실패 · 브라우저에 저장할 수 없습니다.');return;}
    undo={before,after:JSON.stringify(tracked()),rows:files.map(f=>[f,f.rows.slice(),f.status]),manual:new Map(manual)};
    for (const f of files) {
      if (f.kind==='tactic-detail') continue;
      f.rows=f.rows.filter(r=>!ids.has(r.id));
      if (hashes.includes(f.hash)) f.status='committed';
    }
    for (const id of ids) manual.delete(id);
    V4Inventory.refresh();draw();
    message(`신규 장수 ${generals} · 신규 전법 ${tactics} · 갱신 ${updates} · 중복 제외 ${unchanged+stats.repeated+files.filter(f=>f.status==='duplicate').length} · 실패 ${errors.length}${errors.length?' · '+errors.join(' / '):''}`);
  }
  function revert() {
    if (!undo||running) return;
    if (JSON.stringify(tracked())!==undo.after) {message('등록 후 보유 기록이 변경되었습니다. 현재 기록을 보존했습니다.');return;}
    const current=structuredClone(tracked());
    Object.assign(state,undo.before);
    if (!saveState()) {Object.assign(state,current);message('취소 결과를 저장하지 못했습니다.');return;}
    for (const [f,rows,status] of undo.rows) Object.assign(f,{rows,status});
    for (const [id,row] of undo.manual) manual.set(id,row);
    undo=null;V4Inventory.refresh();draw();message('직전 일괄 등록을 취소했습니다.');
  }
  async function evidence(file) {
    if (running) return;
    let transcription=file.raw;
    if (worker) {
      let bitmap;
      try { running=true;controls();bitmap=await createImageBitmap(file.file);transcription=(await read(worker,canvas(bitmap,undefined,1.5),11,{})).text; }
      finally {bitmap?.close();running=false;controls();}
    }
    const data={kind:'관리자 검증 후보',image:file.index,sha256:file.hash,text:transcription,candidates:file.rows.map(r=>({id:r.id,name:r.name}))};
    const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})), link=document.createElement('a');
    link.href=url;link.download='전법_검증후보.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function preview(detail) {
    const f=files[Number(detail.dataset.preview)-1], img=detail.querySelector('img');
    if (!f||img.src||!detail.open) return;
    if (!detail.dataset.end) {img.src=img.dataset.url=URL.createObjectURL(f.file);return;}
    void createImageBitmap(f.file).then(bitmap=>{
      const crop=canvas(bitmap,[.145+Number(detail.dataset.column)*.09,Math.max(0,Number(detail.dataset.end)-.32),.082,.31],1);
      img.src=crop.toDataURL();bitmap.close();
    }).catch(()=>{img.src=img.dataset.url=URL.createObjectURL(f.file);});
  }
  function bind() {
    const drop=el('ocr-drop'), root=el('ocr-files');
    el('member-screenshot').onchange=e=>{void addFiles([...e.target.files]);e.target.value='';};
    drop.ondragover=e=>e.preventDefault();
    drop.ondrop=e=>{e.preventDefault();void addFiles([...e.dataTransfer.files]);};
    el('ocr-run').onclick=()=>void run(false);
    el('ocr-retry').onclick=()=>void run(true);
    el('ocr-cancel').onclick=cancel;
    el('ocr-commit').onclick=commit;
    el('ocr-undo').onclick=revert;
    el('ocr-normal').ontoggle=e=>{if (e.target.open) showNormal();};
    el('ocr-normal-items').onclick=e=>{
      if (!e.target.dataset.demote) return;
      const f=files[Number(e.target.dataset.demote)-1], row=f?.rows.find(r=>r.id===e.target.dataset.id);
      if (row) {row.normal=false;row.reason='사용자 확인';draw();}
    };
    el('ocr-all').onclick=e=>{
      const selectable=table().uncertain.filter(({r})=>r.id&&r.ownership!=='unknown');
      const select=!selectable.every(({r})=>r.include);
      for (const {r} of selectable) r.include=select;
      e.target.textContent=select?'전체 해제':'전체 선택';draw();
    };
    root.addEventListener('toggle',e=>{if (e.target.matches('[data-preview]')) preview(e.target);},true);
    root.onclick=e=>{if (e.target.dataset.evidence) void evidence(files[Number(e.target.dataset.evidence)-1]).catch(error=>message(error.message));};
    root.onchange=e=>{
      if (e.target.dataset.kind && e.target.value&&!running) {
        const f=files[Number(e.target.dataset.kind)-1];
        f.override=e.target.value;f.status='pending';void run(false);return;
      }
      const node=e.target.closest('[data-candidate]');
      const pair=node&&table().uncertain[Number(node.dataset.candidate)];
      if (!pair) return;
      const {f,r}=pair;
      if (e.target.matches('[data-choice]')) {r.id=e.target.value;r.include=false;draw();return;}
      if (e.target.matches('[data-name]')) {
        const item=docRows(f.kind).find(row=>clean(row.name)===clean(e.target.value));
        r.id=item?.id ?? '';r.name=item?.name ?? r.name;r.include=false;r.rank='';r.level='';r.awake='';r.count='';
        node.querySelector('[data-select-row]').checked=false;
        node.querySelector('[data-name-result]').textContent=item?'이름 확인 완료':'기준 DB 이름과 일치하지 않습니다.';
      }
      if (e.target.matches('[data-select-row]')) {
        r.include=Boolean(r.id&&e.target.checked);
        if (!r.include) e.target.checked=false;
        if (!r.id) message('정확한 장수 유형 또는 이름을 먼저 선택하세요.');
      }
      if (e.target.dataset.value) r[e.target.dataset.value]=e.target.value.trim();
      updatePreview();
    };
    for (const [id,kind] of [['ocr-general','general-list'],['ocr-tactic','tactic-list']]) el(id).onclick=()=>{
      searchKind=kind;
      for (const key of ['ocr-general','ocr-tactic']) {el(key).classList.toggle('active',id===key);el(key).setAttribute('aria-pressed',String(id===key));}
      el('ocr-search').placeholder=(generalKind(kind)?'장수':'전법')+' 이름 검색';
      el('ocr-search').value='';renderSearch();el('ocr-search').focus();
    };
    el('ocr-search').oninput=renderSearch;
    el('ocr-matches').onclick=e=>{
      const item=aliases(searchKind,e.target.dataset.add);
      if (!item) return;
      manual.set(item.id,{f:{kind:searchKind},r:proposal(item,{include:true})});
      el('ocr-search').value='';renderSearch();updatePreview();el('ocr-search').focus();
    };
    el('ocr-added').onclick=e=>{
      if (e.target.dataset.remove) {manual.delete(e.target.dataset.remove);renderSearch();updatePreview();}
    };
    draw();
  }
  window.addEventListener('DOMContentLoaded',bind);
  window.addEventListener('lab-catalog-ready',draw);
  return {metrics:()=>structuredClone(timing),results:()=>files.map(({kind,status,rows,slots,index,raw})=>({kind,status,rows:structuredClone(rows),slots,index,raw}))};
})();
