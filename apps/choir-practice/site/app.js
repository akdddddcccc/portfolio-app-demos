'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  songs: [], song: null, songIndex: 0, bpm: 66, position: 0,
  selection: null, playback: null, audio: null, master: null,
  voices: new Set(), requestId: 0, rowViews: [], measureViews: new Map(),
  focusMeasure: null, focusNote: -1, activeRow: -1, activeMeasure: null,
  raf: 0, timer: 0, dragging: false, resumeAfterSeek: false, continuous: true, pending: false, trackMix: {}, trackGains: new Map(), role:null
};
const EPS = 1e-6;
const ROLE_LABELS={tenor:'男高',soprano:'女高',bass:'男低',alto:'女中',transition:'过渡（待确认）'};
function shisongGroup(n){return n<=17?'男声引子':n<=41?'女声双声部':n<=91?'男生第二行 / 女生第一行':n<=100?'过渡 · 待确认':n===116?'男高下音 / 女高上音':'男声双声部（男高第一行）'}
function numberedDegree(pitch,base){
 if(pitch==null)return '0';
 const oct=Math.floor((pitch-base)/12),pc=((pitch-base)%12+12)%12;
 const names=['1','#1','2','#2','3','4','#4','5','#5','6','#6','7'];
 return names[pc]+(oct<0?'l'.repeat(-oct):'h'.repeat(oct));
}
function roleNotes(measure){return state.song?.tracks.find(t=>t.id===state.role)?.notesByMeasure?.[String(measure.number)]||[{pitch:null,degree:'0',duration:measure.endBeat-measure.startBeat,start:measure.startBeat,end:measure.endBeat}]}
function roleSings(measure){return roleNotes(measure).some(n=>n.pitch!=null)}

const PLAY_ICON = '<path d="M8 5.5 19 12 8 18.5Z" fill="currentColor"/>';
const PAUSE_ICON = '<path d="M7 5.5h4v13H7zm6 0h4v13h-4z" fill="currentColor"/>';

function create(tag, className, txt) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (txt !== undefined) el.textContent = txt;
  return el;
}
function numeric(x, fallback) {
  const n = Number(x);
  return Number.isFinite(n) ? n : fallback;
}
function normalizeSong(song) {
  let cursor = 0, last = null;
  const events = [], measures = [], rows = (song.rows || []).map((raw, rowIndex) => {
    const row = { ...raw, rowIndex, startBeat: cursor };
    row.measures = (raw.measures || []).map((m, localIndex) => {
      const measure = {...m, rowIndex, localIndex, startBeat: cursor, notes: []};
      for (const rawNote of m.notes || []) {
        const duration = numeric(rawNote.duration, 0);
        if (!(duration > 0)) continue;
        const pitch = rawNote.pitch == null ? null : numeric(rawNote.pitch, null);
        const note = {...rawNote, duration, pitch, start: cursor, end: cursor + duration};
        note.degree = String(rawNote.degree ?? (pitch == null ? '0' : '?'));
        measure.notes.push(note);
        if (rawNote.tied && pitch != null && last && last.pitch === pitch && Math.abs(last.end - cursor) < EPS) {
          last.end += duration;
        } else {
          last = {pitch, start: cursor, end: cursor + duration};
          events.push(last);
        }
        cursor += duration;
      }
      const expected = numeric(m.beats, cursor - measure.startBeat);
      const extra = expected - (cursor - measure.startBeat);
      if (extra > EPS) {
        measure.notes.push({pitch:null,degree:'0',duration:extra,start:cursor,end:cursor+extra});
        last = {pitch:null,start:cursor,end:cursor+extra};
        events.push(last);
        cursor += extra;
      }
      measure.endBeat = cursor;
      measure.number = m.number ?? (measures.length + 1);
      measures.push(measure);
      return measure;
    });
    row.endBeat = cursor;
    row.start = raw.start ?? row.measures[0]?.number;
    row.end = raw.end ?? row.measures.at(-1)?.number;
    return row;
  });
  const lower=Object.fromEntries(measures.map(m=>[String(m.number),m.notes]));
  let sources;
  if(song.id==='shisong'){
    const upper=song.voices?.find(v=>v.id==='first')?.measures||{};
    sources=Object.keys(ROLE_LABELS).map(id=>({id,label:ROLE_LABELS[id],measures:{}}));
    const sourceById=Object.fromEntries(sources.map(v=>[v.id,v.measures]));
    const assign=(id,n,notes,shift,base)=>{if(!notes)return;sourceById[id][n]=notes.map(x=>{const pitch=x.pitch==null?null:x.pitch+shift;return {...x,pitch,degree:numberedDegree(pitch,base)}})};
    for(const m of measures){
      const n=Number(m.number),up=upper[n],lo=lower[n],femaleBase=n>=101?60:58,maleBase=femaleBase-12;
      if(n>=18&&n<=41){assign('soprano',n,up,0,femaleBase);assign('alto',n,lo,12,femaleBase)}
      else if(n>=42&&n<=91){assign('tenor',n,lo,0,maleBase);assign('bass',n,lo,0,maleBase);assign('soprano',n,up,0,femaleBase);assign('alto',n,up,0,femaleBase)}
      else if(n>=95&&n<=100){assign('transition',n,up,0,femaleBase)}
      else if(n===116){
        // First staff divisi: lower written note 7 = B4; tenor sings B3. Upper written 2 with upper dot = D5, soprano.
        assign('tenor',n,[{pitch:71,duration:2,tied:false}],-12,maleBase);
        assign('soprano',n,up,0,femaleBase);
        assign('bass',n,lo,0,maleBase);
      }
      else if(n>=101){assign('tenor',n,up,-12,maleBase);assign('bass',n,lo,0,maleBase)}
      else{assign('tenor',n,lo,0,maleBase);assign('bass',n,up,-12,maleBase)}
    }
  }else{
    sources=[{id:'tenor',label:ROLE_LABELS.tenor,measures:lower},...(song.voices||[]).map(v=>({...v,label:ROLE_LABELS[v.id]||v.label}))];
  }
  const tracks=[];
  for(const voice of sources){
    const voiceEvents=[],coveredNumbers=[],notesByMeasure={};let lastEvent=null,covered=0;
    for(const measure of measures){
      const rawNotes=voice.measures?.[String(measure.number)];
      if(!Array.isArray(rawNotes))continue;
      let beat=measure.startBeat;
      const expected=measure.endBeat-measure.startBeat;
      const sum=rawNotes.reduce((a,n)=>a+numeric(n.duration,0),0);
      if(Math.abs(sum-expected)>1e-4)continue;
      covered++;coveredNumbers.push(measure.number);const display=[];
      for(const n of rawNotes){
        const duration=numeric(n.duration,0),pitch=n.pitch==null?null:numeric(n.pitch,null);
        if(duration<=EPS)continue;
        const isFemale=voice.id==='soprano'||voice.id==='alto';
        const base=song.id==='wanjiang'?(Number(measure.number)>=59?57:55)+(isFemale?12:0):(Number(measure.number)>=101?48:46)+(isFemale?12:0);
        display.push({...n,pitch,duration,degree:n.degree??numberedDegree(pitch,base),start:beat,end:beat+duration});
        if(n.tied&&pitch!=null&&lastEvent?.pitch===pitch&&Math.abs(lastEvent.end-beat)<EPS)lastEvent.end+=duration;
        else{lastEvent={pitch,start:beat,end:beat+duration};voiceEvents.push(lastEvent)}
        beat+=duration;
      }
      notesByMeasure[String(measure.number)]=display;
    }
    tracks.push({id:voice.id,label:voice.label,events:voiceEvents,coverage:covered,coveredNumbers,notesByMeasure});
  }
  return {...song, rows, measures, events, tracks, totalBeats:cursor, tempo:numeric(song.tempo,66)};
}

function degreeNode(note) {
  const n = create('span','n');
  const text = String(note.degree ?? (note.pitch == null ? '0' : '?'));
  const plain = text.replace(/^~/,'');
  const match = plain.match(/^([#♯b♭]?)([0-7])([lh↓↑]*)/);
  if (match) {
    n.textContent = ((match[1]==='b'||match[1]==='♭')?'♭':'') + match[2];
    if (match[1]==='#'||match[1]==='♯') n.classList.add('sharp');
    if (/[l↓]/.test(match[3])) n.classList.add('low');
    if (/[h↑]/.test(match[3])) n.classList.add('high');
  } else n.textContent = plain;
  if (note.pitch == null) n.classList.add('is-rest');
  if (note.tied) n.classList.add('is-tied');
  n.title = (note.pitch == null ? '休止' : noteName(note.pitch)) + ' · ' + Number(note.duration.toFixed(3))+' 拍';
  return n;
}
function noteName(pitch) {
  if (pitch == null) return '休止';
  const names = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
  return names[((pitch % 12)+12)%12] + (Math.floor(pitch/12)-1);
}
function rangeText(row) {
  return row.start === row.end ? '第 '+row.start+' 小节' : '第 '+row.start+' — '+row.end+' 小节';
}
function rowTitle(row) { return '第 '+(row.rowIndex + 1)+' 行'; }
function renderTabs() {
  const parent = $('song-tabs');
  parent.replaceChildren();
  state.songs.forEach((song,i) => {
    const b = create('button','song-tab',song.title);
    b.type='button';b.setAttribute('role','tab');b.setAttribute('aria-selected',String(i===state.songIndex));
    b.addEventListener('click',()=>chooseSong(i));
    b.addEventListener('keydown',(ev)=>{
      if (ev.key==='ArrowRight' || ev.key==='ArrowLeft') {
        ev.preventDefault();
        const next=(i+(ev.key==='ArrowRight'?1:-1)+state.songs.length)%state.songs.length;
        chooseSong(next);
        parent.children[next]?.focus();
      }
    });
    parent.append(b);
  });
}
function makeFallback(row) {
  const f = create('div','score-fallback');
  for (const m of row.measures) {
    const line = create('span');
    for (const note of roleNotes(m)) line.append(degreeNode(note));
    f.append(line);
  }
  return f;
}
function renderScore() {
  const song=state.song;
  $('song-title').textContent=song.title;
  $('song-part').textContent=ROLE_LABELS[state.role]+' · 我的声部';
  let desc=song.description || '按原谱逐行与逐小节练习。';
  if (song.title.includes('十送') && !/第二声部/.test(desc)) desc+=' 暂按第二声部与 76 BPM 制作，原谱未标注男高音与精确速度。';
  $('song-description').textContent=song.id==='shisong'?'1–17 男声引子，18–41 女声，42–91 男生第二行、女生第一行，92–100 待确认。101 起男高第一行、男低第二行，第116小节男高唱第一行分声的下音、女高唱上音。':desc;
  $('score-role-hint').textContent='小节下方数字按'+ROLE_LABELS[state.role]+'显示；原谱图片内蓝色底纹为旧版固定标记，不代表当前选定声部。';
  $('song-meta').textContent=song.rows.length+' 行 · '+song.measures.length+' 小节';
  const list=$('score-list');
  list.replaceChildren();
  state.rowViews=[];state.measureViews=new Map();
  state.activeRow=-1;state.activeMeasure=null;state.focusMeasure=null;state.focusNote=-1;
  for (const row of song.rows) {
    const card=create('section','score-row');
    const header=create('button','row-head');header.type='button';
    const heading=create('span','row-heading');
    const title=create('span','row-number',rowTitle(row));
    const detail=create('span','row-range',rangeText(row)+(row.page?' · 原谱 '+row.page+' 页':'')+(song.id==='shisong'?' · '+[...new Set(row.measures.map(m=>shisongGroup(Number(m.number))))].join(' / '):''));
    heading.append(title,detail);
    const action=create('span','row-action');
    action.append(create('span','row-play-icon','▶'),create('span',null,'从此行播放'));
    header.append(heading,action);
    header.setAttribute('aria-label','播放'+rowTitle(row)+'，'+rangeText(row));
    header.addEventListener('click',()=>selectRow(row.rowIndex,true));
    const preview=create('button','score-click');preview.type='button';
    preview.setAttribute('aria-label','点击原谱播放'+rowTitle(row));
    preview.addEventListener('click',()=>selectRow(row.rowIndex,true));
    if (row.image) {
      const image=create('img');
      image.alt=song.title+' '+rowTitle(row)+' '+rangeText(row)+' 原谱';
      image.loading=row.rowIndex<3?'eager':'lazy';image.decoding='async';
      image.addEventListener('error',()=>preview.replaceChildren(makeFallback(row)),{once:true});
      image.src=row.image;
      preview.append(image);
    } else preview.append(makeFallback(row));
    const grid=create('div','measure-grid');
    grid.style.setProperty('--count',String(Math.max(row.measures.length,1)));
    for (const measure of row.measures) {
      const b=create('button','measure-btn');b.type='button';
      b.title='播放第 '+measure.number+' 小节';
      b.setAttribute('aria-label',b.title);
      const number=create('span','measure-number','小节 '+measure.number);
      const mini=create('span','measure-mini');
      for (const note of roleNotes(measure)) mini.append(degreeNode(note));
      if(!roleSings(measure)){b.classList.add('is-rest-role');mini.append(create('span','role-rest','本声部休息'))}
      b.append(number,mini);
      b.addEventListener('click',()=>selectMeasure(measure,true));
      grid.append(b);
      state.measureViews.set(String(measure.number),b);
    }
    card.append(header,preview,grid);
    list.append(card);
    state.rowViews.push({card,preview,header,action});
  }
}
function chooseSong(index) {
  if (!state.songs[index]) return;
  stopPlayback();
  state.songIndex=index;state.song=state.songs[index];
  state.bpm=state.song.tempo;state.position=0;state.selection=null;
  renderTabs();renderScore();renderMixer();
  $('tempo').value=String(state.bpm);
  if (state.song.rows.length) selectRow(0,false);
}
function setSelection(selection,autoplay,scroll) {
  const same=state.selection?.type===selection.type&&state.selection?.start===selection.start;
  if(autoplay&&same&&(state.playback||state.pending)){stopPlayback();updateUI();return}
  stopPlayback();
  selection.segmentEnd=selection.end;
  if(state.continuous&&selection.type!=='all')selection.end=state.song.totalBeats;
  state.selection=selection;state.position=selection.start;
  $('selection-label').textContent=selection.label;
  $('selection-details').textContent=selection.details+(state.continuous&&selection.type!=='all'?' · 连续至曲末':'');
  $('mini-title').textContent=state.song.title+' · '+selection.label;
  updateUI();
  if (scroll && selection.rowIndex>=0) {
    const card=state.rowViews[selection.rowIndex]?.card;
    // Only move the screen when it is genuinely off-screen.
    if (card) {
      const rect=card.getBoundingClientRect();
      if (rect.bottom<80 || rect.top>innerHeight-70) card.scrollIntoView({behavior:'smooth',block:'nearest'});
    }
  }
  if (autoplay) beginPlayback(selection.start);
}
function selectRow(index,autoplay=true,scroll=false) {
  const row=state.song?.rows[index];
  if (!row) return;
  setSelection({type:'row',label:rowTitle(row),details:rangeText(row)+(row.page?' · 原谱 '+row.page+' 页':''),
    start:row.startBeat,end:row.endBeat,rowIndex:index},autoplay,scroll);
}
function selectMeasure(m,autoplay=true) {
  const row=state.song.rows[m.rowIndex];
  setSelection({type:'measure',label:'第 '+m.number+' 小节',details:rowTitle(row)+(row.page?' · 原谱 '+row.page+' 页':''),
    start:m.startBeat,end:m.endBeat,rowIndex:m.rowIndex,measure:String(m.number)},autoplay,false);
}
function setPlayMode(continuous){
  if(state.continuous===continuous)return;
  const playing=Boolean(state.playback||state.pending),pos=state.playback?playingPosition():state.position;
  stopPlayback();state.continuous=continuous;
  $('continuous-mode').classList.toggle('mode-active',continuous);
  $('segment-mode').classList.toggle('mode-active',!continuous);
  $('continuous-mode').setAttribute('aria-pressed',String(continuous));
  $('segment-mode').setAttribute('aria-pressed',String(!continuous));
  const sel=state.selection;if(!sel)return;
  if(sel.type!=='all')sel.end=continuous?state.song.totalBeats:sel.segmentEnd;
  state.position=pos>=sel.end-EPS?sel.start:Math.max(sel.start,pos);
  $('selection-details').textContent=sel.details+(continuous&&sel.type!=='all'?' · 连续至曲末':'');
  if(playing)beginPlayback(state.position);else updateUI();
}
function coverageRanges(numbers){
  const ranges=[];for(const number of numbers||[]){const n=Number(number),tail=ranges.at(-1);if(tail&&n===tail[1]+1)tail[1]=n;else ranges.push([n,n])}
  return ranges.map(([a,b])=>a===b?String(a):a+'–'+b).join('、');
}
function renderMixer(){
  const host=$('mixer-tracks');host.replaceChildren();
  $('mix-role-hint').textContent='当前：'+ROLE_LABELS[state.role]+' · 默认全声部混音，你的声部为125%，其他65%。';
  for(const gain of state.trackGains.values()){try{gain.disconnect()}catch{}}
  state.trackMix={};state.trackGains=new Map();
  for(const track of state.song.tracks){
    const isTenor=track.id===state.role,available=track.coverage>0;
    state.trackMix[track.id]={enabled:available,level:isTenor?1.25:.65};
    const row=create('div','mixer-track'+(isTenor?' own':'')),label=create('label'),check=create('input'),out=create('output',null,Math.round(state.trackMix[track.id].level*100)+'%'),slider=create('input');
    check.type='checkbox';check.checked=available;check.disabled=!available;check.id='track-'+track.id;
    label.append(check,document.createTextNode(track.label+(isTenor?' · 我的声部':'')+(available?'':'（待录入）')));
    slider.type='range';slider.min='0';slider.max='200';slider.step='5';slider.value=String(Math.round(state.trackMix[track.id].level*100));slider.disabled=!available;slider.setAttribute('aria-label',track.label+' 音量');
    check.addEventListener('change',()=>{state.trackMix[track.id].enabled=check.checked;updateTrackGain(track.id);updateMixButtons()});
    slider.addEventListener('input',()=>{state.trackMix[track.id].level=Number(slider.value)/100;out.textContent=slider.value+'%';updateTrackGain(track.id)});
    row.append(label,out,slider);host.append(row);
    if(state.audio)ensureTrackGain(track.id);
  }
  const missing=state.song.tracks.filter(t=>t.id!==state.role&&t.coverage<state.song.measures.length);
  $('mixer-coverage').textContent=state.song.id==='shisong'?'42–91 小节：男高与男低同唱第二行，女高与女中同唱第一行。92–94 暂沿用上版男声，95–100 未分配过渡。':state.song.tracks.length===1?'其他声部尚未录入，暂仅有原男高音轨。':missing.length?'部分声部仅覆盖已录入小节，未录入部分保持静音：'+missing.map(t=>t.label+' '+t.coverage+'/'+state.song.measures.length+'（'+(coverageRanges(t.coveredNumbers)||'无')+'）').join('；'):'所有声部按同一节拍同步；可实时调整音量。';
  updateMixButtons();
}
function updateMixButtons(){
 const enabled=state.song?.tracks.filter(t=>state.trackMix[t.id]?.enabled)||[];
 const all=state.song?.tracks.filter(t=>t.coverage>0)||[];
 const solo=enabled.length===1&&enabled[0].id===state.role,mix=enabled.length===all.length&&all.length>0;
 $('solo-tenor').classList.toggle('mode-active',solo);$('solo-tenor').setAttribute('aria-pressed',String(solo));
 $('all-voices').classList.toggle('mode-active',mix);$('all-voices').setAttribute('aria-pressed',String(mix));
}
function ensureTrackGain(id){
  if(!state.audio)return null;
  let node=state.trackGains.get(id);
  if(!node){node=state.audio.createGain();node.connect(state.master);state.trackGains.set(id,node);node.gain.value=state.trackMix[id]?.enabled?state.trackMix[id].level:0}
  return node;
}
function updateTrackGain(id){
  const node=ensureTrackGain(id),mix=state.trackMix[id];if(node&&mix)node.gain.setTargetAtTime(mix.enabled?mix.level:0,state.audio.currentTime,.025);
}
function selectAll() {
  const song=state.song;
  if (!song) return;
  setSelection({type:'all',label:'完整曲目',details:song.title+' · '+song.measures.length+' 小节',
    start:0,end:song.totalBeats,rowIndex:-1},true,false);
  state.rowViews[0]?.card.scrollIntoView({behavior:'smooth',block:'start'});
}

async function ensureAudio() {
  if (!state.audio) {
    const AudioContext=window.AudioContext||window.webkitAudioContext;
    if (!AudioContext) throw new Error('当前浏览器不支持实时音频播放。');
    const ctx=new AudioContext();
    const master=ctx.createGain();
    master.gain.value=.82;
    const compressor=ctx.createDynamicsCompressor();
    compressor.threshold.value=-18;compressor.knee.value=14;compressor.ratio.value=4;compressor.attack.value=.003;compressor.release.value=.16;
    master.connect(compressor);compressor.connect(ctx.destination);
    state.audio=ctx;state.master=master;
  }
  if (state.audio.state==='suspended') await state.audio.resume();
  for(const t of state.song.tracks)ensureTrackGain(t.id);
  return state.audio;
}
function pianoTone(pitch,when,length,trackId='tenor') {
  if (pitch==null || length<=EPS || !state.audio) return;
  const ctx=state.audio,now=ctx.currentTime;
  when=Math.max(when,now+.006);
  const dur=Math.max(.025,length);
  // Soft harmonic attack, a sustained fundamental, and progressively faster
  // partial decay emulate a piano-like timbre while preserving exact pitch.
  const f=440*Math.pow(2,(pitch-69)/12);
  const partials=[[1,.22,2.9],[2,.105,.9],[3,.05,.52],[4,.026,.3],[5,.014,.2]];
  const voice={nodes:[],gains:[]};
  const end=when+Math.max(.012,dur-Math.min(.035,dur*.1));
  const releaseEnd=end+.075;
  for (let index=0;index<partials.length;index++) {
    const [ratio,amplitude,decay]=partials[index];
    const osc=ctx.createOscillator(),gain=ctx.createGain();
    osc.type='sine';
    osc.frequency.setValueAtTime(f*ratio*Math.sqrt(1+0.00008*ratio*ratio),when);
    const attack=Math.min(.013,Math.max(.004,dur*.18));
    const a=amplitude*(1-(pitch-60)*.002);
    gain.gain.setValueAtTime(.00001,when);
    gain.gain.exponentialRampToValueAtTime(Math.max(.0001,a),when+attack);
    gain.gain.exponentialRampToValueAtTime(Math.max(.00005,a*Math.exp(-(end-when)/decay)),Math.max(end,when+attack+.001));
    gain.gain.exponentialRampToValueAtTime(.00001,Math.max(releaseEnd,when+attack+.005));
    osc.connect(gain);gain.connect(ensureTrackGain(trackId)||state.master);
    osc.start(when);osc.stop(Math.max(releaseEnd,when+attack+.01)+.01);
    voice.nodes.push(osc);voice.gains.push(gain);
    if (index===0) osc.onended=()=>{
      state.voices.delete(voice);
      for (const node of [...voice.nodes,...voice.gains]) {try{node.disconnect();}catch{}}
    };
  }
  state.voices.add(voice);
}
function silenceVoices() {
  if (!state.audio) return;
  const t=state.audio.currentTime;
  for (const voice of state.voices) {
    for (const gain of voice.gains) {
      try {
        gain.gain.cancelScheduledValues(t);gain.gain.setTargetAtTime(.00001,t,.008);
      } catch {}
    }
    for (const osc of voice.nodes) {try {osc.stop(t+.034);} catch {}}
  }
  state.voices.clear();
}
function clearSchedule() {
  clearInterval(state.timer);state.timer=0;
  cancelAnimationFrame(state.raf);state.raf=0;
  silenceVoices();state.playback=null;
}
function playingPosition(pb=state.playback) {
  if (!pb || !state.audio) return state.position;
  const elapsed=Math.max(0,(state.audio.currentTime-pb.anchorTime)*pb.bpm/60);
  const first=pb.selection.end-pb.anchorBeat;
  if (elapsed<first) return pb.anchorBeat+elapsed;
  if (pb.loop) return pb.selection.start+(elapsed-first)%(pb.selection.end-pb.selection.start);
  return pb.selection.end;
}
function stopPlayback() {
  state.requestId++;state.pending=false;
  if (state.playback) state.position=playingPosition();
  clearSchedule();
}
function findFirstEvent(beat,list) {let lo=0,hi=list.length;
  while (lo<hi) {const mid=(lo+hi)>>1;if(list[mid].end<=beat+EPS)lo=mid+1;else hi=mid;}
  return lo;
}
function cycleAt(fromBeat,fromTime,pb) {
  return {fromBeat,fromTime,indices:state.song.tracks.map(t=>findFirstEvent(fromBeat,t.events)),endTime:fromTime+(pb.selection.end-fromBeat)*60/pb.bpm};
}
function scheduleTick() {
  const pb=state.playback;
  if(!pb || !state.audio) return;
  const now=state.audio.currentTime,horizon=now+.3,beatSec=60/pb.bpm;
  let loops=0;
  while (loops++<12) {
    const cycle=pb.cycle;
    for(let t=0;t<state.song.tracks.length;t++){
    const track=state.song.tracks[t],events=track.events;
    while(cycle.indices[t]<events.length) {
      const event=events[cycle.indices[t]];
      if (event.start>=pb.selection.end-EPS) {cycle.indices[t]=events.length;break;}
      const start=Math.max(cycle.fromBeat,event.start),end=Math.min(pb.selection.end,event.end);
      const when=cycle.fromTime+(start-cycle.fromBeat)*beatSec;
      if (when>horizon) break;
      cycle.indices[t]++;
      if (end<=start+EPS || event.pitch==null) continue;
      const late=Math.max(0,now-when);
      const length=(end-start)*beatSec-late;
      if (length>.015) pianoTone(event.pitch,Math.max(when,now+.006),length,track.id);
    }}
    if (cycle.endTime<=horizon && pb.loop) {
      pb.cycle=cycleAt(pb.selection.start,cycle.endTime,pb);
      continue;
    }
    break;
  }
  if (!pb.loop && now>=pb.anchorTime+(pb.selection.end-pb.anchorBeat)*beatSec) finishPlayback();
}
function paintFrame() {
  if (!state.playback) return;
  state.position=playingPosition();
  updateUI();
  state.raf=requestAnimationFrame(paintFrame);
}
function finishPlayback() {
  if (!state.selection) return;
  state.position=state.selection.end;clearSchedule();updateUI();
}
async function beginPlayback(beat) {
  if(!state.selection || state.selection.end-state.selection.start<=EPS) return;
  stopPlayback();
  const request=++state.requestId;state.pending=true;
  const selection={...state.selection};
  beat=Math.max(selection.start,Math.min(beat,selection.end));
  if(beat>=selection.end-EPS)beat=selection.start;
  state.position=beat;
  try {
    await ensureAudio();
    if(request!==state.requestId)return;
    const pb={selection,bpm:state.bpm,anchorBeat:beat,anchorTime:state.audio.currentTime+.045,loop:$('loop').checked};
    pb.cycle=cycleAt(beat,pb.anchorTime,pb);
    state.pending=false;state.playback=pb;
    $('load-error').hidden=true;
    scheduleTick();state.timer=setInterval(scheduleTick,25);
    state.raf=requestAnimationFrame(paintFrame);updateUI();
  } catch (error) {
    if(request!==state.requestId)return;
    state.pending=false;
    $('load-error').textContent='无法开始播放：'+error.message+'。请点击播放键重试。';
    $('load-error').hidden=false;
    updateUI();
  }
}
function togglePlay() {
  if(!state.role)return;
  if(state.playback||state.pending) {stopPlayback();updateUI();}
  else if(state.selection) beginPlayback(state.position);
}
function getMeasureAt(beat) {
  if (!state.song?.measures.length) return null;
  beat=Math.max(0,Math.min(beat,state.song.totalBeats-EPS));
  const list=state.song.measures;let lo=0,hi=list.length;
  while(lo<hi){const mid=(lo+hi)>>1;if(list[mid].endBeat<=beat+EPS)lo=mid+1;else hi=mid;}
  return list[Math.min(list.length-1,lo)];
}
function timeText(sec) {
  const n=Math.max(0,Math.floor(sec+.001));
  return Math.floor(n/60)+':'+String(n%60).padStart(2,'0');
}
function updateUI() {
  if(!state.selection || !state.song) return;
  const playing=Boolean(state.playback),sel=state.selection;
  const pos=Math.max(sel.start,Math.min(sel.end,state.position));
  const width=Math.max(EPS,sel.end-sel.start),ratio=(pos-sel.start)/width;
  for (const button of [$('play'),$('mini-play')]) {
    const current=playing?'暂停':'播放';
    if(button.getAttribute('aria-label')!==current){
      button.setAttribute('aria-label',current);button.querySelector('svg').innerHTML=playing?PAUSE_ICON:PLAY_ICON;
    }
  }
  $('status-dot').classList.toggle('playing',playing);
  $('status-text').textContent=playing?'正在播放':ratio>=.999?'播放完毕':ratio>0.001?'已暂停':'准备播放';
  $('bpm-display').textContent=state.bpm+' BPM';
  $('elapsed').textContent=timeText((pos-sel.start)*60/state.bpm);
  $('total').textContent=timeText(width*60/state.bpm);
  if(!state.dragging)$('seek').value=String(Math.round(ratio*1000));
  $('mini-progress-bar').style.width=(ratio*100)+'%';
  const probe=pos>=sel.end-EPS?Math.max(sel.start,sel.end-.00001):pos;
  const measure=getMeasureAt(probe);
  const rowIndex=measure?.rowIndex??sel.rowIndex;
  $('prev').disabled=rowIndex<=0;
  $('next').disabled=$('mini-next').disabled=rowIndex>=state.song.rows.length-1;
  $('mini-status').textContent=(playing?'播放中':'已就绪')+' · 小节 '+(measure?.number??'—')+' · '+state.bpm+' BPM';
  for(let i=0;i<state.rowViews.length;i++){
    const view=state.rowViews[i],active=i===rowIndex,selected=(sel.type==='row'&&i===sel.rowIndex);
    view.card.classList.toggle('is-active',active||selected);
    view.card.classList.toggle('is-playing',active&&playing);
    view.preview.classList.toggle('is-active',active&&playing);
  }
  for(const [key,b] of state.measureViews){
    const current=(String(measure?.number)===key&&playing);
    b.classList.toggle('is-current',current);
    b.classList.toggle('is-selected',(sel.type==='measure'&&key===sel.measure)||(!playing&&String(measure?.number)===key));
  }
  if(measure){
    if(state.focusMeasure!==measure){
      if(state.focusMeasure){
        const prev=state.measureViews.get(String(state.focusMeasure.number));
        prev?.querySelector('.measure-mini .n.is-current-mini')?.classList.remove('is-current-mini');
      }
      state.focusMeasure=measure;state.focusNote=-1;
      $('focus-measure').textContent=String(measure.number);
      const list=$('focus-notes');list.replaceChildren();
      for(const n of roleNotes(measure)){const box=create('span','focus-note');box.append(degreeNode(n));list.append(box);}
    }
    const notes=roleNotes(measure);let noteIndex=notes.findIndex(n=>probe>=n.start-EPS&&probe<n.end-EPS);
    if(noteIndex<0)noteIndex=notes.length-1;
    if(noteIndex!==state.focusNote){
      const nodes=$('focus-notes').children;
      for(let i=0;i<nodes.length;i++)nodes[i].classList.toggle('is-current',i===noteIndex);
      const currentChip=state.measureViews.get(String(measure.number));
      const currentNotes=currentChip?.querySelectorAll('.measure-mini .n')||[];
      for(let i=0;i<currentNotes.length;i++)currentNotes[i].classList.toggle('is-current-mini',i===noteIndex);
      state.focusNote=noteIndex;
    }
    const note=notes[noteIndex];
    $('focus-status').textContent=note?(note.pitch==null?'休止符':noteName(note.pitch))+' · '+Number(note.duration.toFixed(3))+' 拍':'';
  }
  // Follow a new row during full-score playback without scrolling for every note.
  if(playing&&(sel.type==='all'||state.continuous)&&state.activeRow!==rowIndex&&state.activeRow!==-1){
    state.rowViews[rowIndex]?.card.scrollIntoView({behavior:'smooth',block:'nearest'});
  }
  state.activeRow=rowIndex;state.activeMeasure=measure?.number;
}
function stepRow(delta) {
  if(!state.song||!state.selection)return;
  const pos=state.playback?playingPosition():state.position;
  const current=getMeasureAt(Math.min(pos,state.selection.end-.00001));
  const index=(current?.rowIndex??state.selection.rowIndex)+delta;
  if(index>=0&&index<state.song.rows.length)selectRow(index,true,true);
}
function changeTempo(value) {
  const next=Math.max(35,Math.min(125,Math.round(numeric(value,state.bpm))));
  if(next===state.bpm)return;
  const playing=Boolean(state.playback);
  const beat=playing?playingPosition():state.position;
  state.bpm=next;$('tempo').value=String(next);
  if(playing)beginPlayback(beat);else updateUI();
}
function seekPreview() {
  if (!state.selection) return;
  if(!state.dragging){
    state.resumeAfterSeek=Boolean(state.playback);
    if(state.playback)stopPlayback();
    state.dragging=true;
  }
  const sel=state.selection;
  state.position=sel.start+(sel.end-sel.start)*Number($('seek').value)/1000;
  updateUI();
}
function seekCommit() {
  if(!state.dragging)return;
  const resume=state.resumeAfterSeek;
  state.dragging=false;state.resumeAfterSeek=false;
  if(resume)beginPlayback(state.position);
  else updateUI();
}

function chooseRole(id){
 if(!['tenor','soprano','bass','alto'].includes(id)||!state.songs.length)return;
 state.role=id;$('role-picker').hidden=true;$('song-tabs').hidden=false;$('workspace').hidden=false;$('mixer-panel').hidden=false;$('mini-player').hidden=false;
 $('change-role').hidden=false;$('change-role').textContent=ROLE_LABELS[id]+' · 切换声部';chooseSong(state.songIndex||0);
}
function openRolePicker(){
 stopPlayback();state.role=null;$('role-picker').hidden=false;$('song-tabs').hidden=true;$('workspace').hidden=true;$('mixer-panel').hidden=true;$('mini-player').hidden=true;$('change-role').hidden=true;
 window.scrollTo({top:0,behavior:'smooth'});
}
function attachControls(){
 document.querySelectorAll('[data-role]').forEach(b=>b.addEventListener('click',()=>chooseRole(b.dataset.role)));
 $('change-role').addEventListener('click',openRolePicker);
  for(const id of ['play','mini-play'])$(id).addEventListener('click',togglePlay);
  $('prev').addEventListener('click',()=>stepRow(-1));
  for(const id of ['next','mini-next'])$(id).addEventListener('click',()=>stepRow(1));
  $('restart').addEventListener('click',()=>state.selection&&beginPlayback(state.selection.start));
  $('play-all').addEventListener('click',selectAll);
  $('continuous-mode').addEventListener('click',()=>setPlayMode(true));
  $('segment-mode').addEventListener('click',()=>setPlayMode(false));
  $('all-voices').addEventListener('click',()=>{for(const t of state.song.tracks){const active=t.coverage>0;state.trackMix[t.id].enabled=active;const box=$('track-'+t.id);if(box)box.checked=active;updateTrackGain(t.id)}updateMixButtons()});
  $('solo-tenor').addEventListener('click',()=>{for(const t of state.song.tracks){const active=t.id===state.role;state.trackMix[t.id].enabled=active;const box=$('track-'+t.id);if(box)box.checked=active;updateTrackGain(t.id)}updateMixButtons()});

  $('tempo').addEventListener('input',()=>changeTempo($('tempo').value));
  $('slow').addEventListener('click',()=>changeTempo(state.song.tempo*.76));
  $('original').addEventListener('click',()=>changeTempo(state.song.tempo));
  $('loop').addEventListener('change',()=>{
    if(state.playback)beginPlayback(playingPosition());
    else updateUI();
  });
  $('seek').addEventListener('input',seekPreview);
  $('seek').addEventListener('change',seekCommit);
  $('seek').addEventListener('pointercancel',seekCommit);
  window.addEventListener('keydown',ev=>{
    if((ev.code==='Space'||ev.key===' ') && !['INPUT','BUTTON','TEXTAREA','SELECT','A'].includes(document.activeElement?.tagName)){
      ev.preventDefault();togglePlay();
    }
  });
}
async function init(){
  attachControls();
  try{
    let raw=window.CHOIR_DATA;
    if (!raw) {
      const response=await fetch('./assets/scores.json?v=roles4');
      if(!response.ok)throw new Error('找不到乐谱文件');
      raw=await response.json();
    }
    state.songs=(raw.songs||[]).map(normalizeSong).filter(s=>s.rows.length && s.totalBeats>0);
    if(!state.songs.length)throw new Error('没有可播放的乐谱');
    $('loading').hidden=true;$('role-picker').hidden=false;
  }catch(error){
    $('loading').hidden=true;
    $('load-error').textContent='乐谱载入失败：'+error.message+'。请刷新重试。';$('load-error').hidden=false;
  }
}
init();
