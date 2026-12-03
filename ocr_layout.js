'use strict';

const OCRLayout = (() => {
  function raster(image, width) {
    const canvas = document.createElement('canvas');
    canvas.width=width;
    canvas.height=Math.round(image.height*width/image.width);
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    return {canvas, data:ctx.getImageData(0,0,canvas.width,canvas.height).data};
  }
  function grid(image) {
    if (image.width/image.height<2.25 || image.width/image.height>2.65) return null;
    const {canvas,data}=raster(image,Math.min(2048,image.width));
    const {width:w,height:h}=canvas;
    const darkness=Array.from({length:h},(_,y)=>{
      let dark=0, n=0;
      for (let c=0;c<8;c++) for (let x=Math.round(w*(.155+c*.09));x<w*(.219+c*.09);x+=2) {
        const i=4*(y*w+x);
        if (Math.max(data[i],data[i+1],data[i+2])<42) dark++;
        n++;
      }
      return dark/n;
    });
    const step=Math.round(w*.1288);
    let best, score=0;
    for (let y=Math.round(h*.17); y<h*.91-step; y++) {
      const second=y+step;
      const ends=[y,second];
      if (darkness[y]<.90 || darkness[second]<.90) continue;
      for (const neighbor of [y-step,second+step]) if (neighbor>h*.16 && neighbor<h*.92 && darkness[neighbor]>.88) ends.push(neighbor);
      const strength=ends.reduce((sum,end)=>sum+darkness[end],0)+ends.length*.12;
      if (strength>score) {score=strength;best=ends.sort((a,b)=>a-b);}
    }
    if (!best) return null;
    // The layout has vertical black gutters at the same eight-column pitch.
    const gutters=Array.from({length:7},(_,i)=>Math.round((.2305+i*.09)*w));
    const aligned=gutters.filter(x=>{
      let hits=0, n=0;
      for (let y=Math.round(h*.14);y<h*.89;y+=3) {
        const i=4*(y*w+x);
        if (Math.max(data[i],data[i+1],data[i+2])<62) hits++;
        n++;
      }
      return hits/n>.70;
    }).length;
    return aligned>=5 ? best.map(y=>y/h) : null;
  }
  function atlas(image, ends) {
    const out=document.createElement('canvas');
    const tileW=245,tileH=76;
    out.width=tileW*4;out.height=tileH*ends.length*2;
    const ctx=out.getContext('2d');
    ctx.fillStyle='#202020';ctx.fillRect(0,0,out.width,out.height);
    ctx.filter='grayscale(1) contrast(1.30)';
    ends.forEach((end,j)=>{
      for (let column=0;column<8;column++) {
        const x=(.160+column*.09)*image.width, y=end*image.height-image.width*.026;
        const tx=column%4*tileW, ty=(j*2+Math.floor(column/4))*tileH;
        ctx.drawImage(image,x,y,image.width*.068,image.width*.020,tx+9,ty+7,tileW-22,tileH-15);
      }
    });
    return {canvas:out, cell:box=>{
      const x=Math.min(3,Math.floor((box.x0+box.x1)/2/tileW));
      const y=Math.floor((box.y0+box.y1)/2/tileH);
      return {column:x+(y%2)*4, end:ends[Math.floor(y/2)]};
    }};
  }
  function iconRank(image, spot, stars) {
    if (!Number.isInteger(stars)||stars<1||stars>5||!spot?.end) return null;
    const slice=document.createElement('canvas');
    slice.width=105;slice.height=15;
    const ctx=slice.getContext('2d',{willReadFrequently:true});
    const w=image.width;
    ctx.drawImage(image,(.169+spot.column*.09)*w,spot.end*image.height-w*.0357,w*.059,w*.014,0,0,105,15);
    const {data}=ctx.getImageData(0,0,105,15);
    const symbols=[];
    for (let j=0;j<stars;j++) {
      let red=0,gold=0;
      const center=Math.round(12+j*19.4);
      for (let x=center-5;x<=center+5;x++) for (let y=3;y<13;y++) {
        const i=4*(y*105+x), r=data[i],g=data[i+1],b=data[i+2];
        if (r>150&&g/r<.61&&b<g*.9) red++;
        if (r>150&&g/r>.65&&g/r<.95&&b<g*.67) gold++;
      }
      if (Math.max(red,gold)<14||Math.min(red,gold)>Math.max(red,gold)*.35) return null;
      symbols.push(red>gold?'R':'G');
    }
    const sequence=symbols.join('');
    return /^R*G*$/.test(sequence) ? sequence.replace(/G/g,'').length : null;
  }
  function badges(image, candidates) {
    const specs=candidates.flatMap(row=>row.spot?.end ? [
      ...(row.choices?[{row,type:'variant',dx:.001,dy:.050,w:.021,h:.021}]:[]),
      {row,type:'awake',dx:.062,dy:.058,w:.021,h:.025},
    ] : []);
    if (!specs.length) return null;
    const tileW=91,tileH=56, columns=8;
    const atlas=document.createElement('canvas');
    atlas.width=columns*tileW;atlas.height=Math.ceil(specs.length/columns)*tileH;
    const ctx=atlas.getContext('2d');
    ctx.fillStyle='#151515';ctx.fillRect(0,0,atlas.width,atlas.height);
    ctx.filter='grayscale(1) contrast(1.56)';
    for (const [i,{row,dx,dy,w,h}] of specs.entries()) {
      const x=(.145+row.spot.column*.09+dx)*image.width;
      const y=row.spot.end*image.height-dy*image.width;
      ctx.drawImage(image,x,y,w*image.width,h*image.width,i%columns*tileW+9,Math.floor(i/columns)*tileH+6,tileW-18,tileH-12);
    }
    return {canvas:atlas,specFor:box=>specs[Math.floor((box.y0+box.y1)/2/tileH)*columns+Math.floor((box.x0+box.x1)/2/tileW)]};
  }
  return {grid,atlas,iconRank,badges};
})();
