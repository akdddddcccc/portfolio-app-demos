'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  songs: [], song: null, songIndex: 0, bpm: 66, position: 0,
  selection: null, playback: null, audio: null, master: null, roomLevel: null,
  pianoSamples: null, pianoLoad: null,
  voices: new Set(), requestId: 0, rowViews: [], measureViews: new Map(),
  focusMeasure: null, focusNote: -1, activeRow: -1, activeMeasure: null,
  raf: 0, timer: 0, dragging: false, resumeAfterSeek: false, continuous: true, pending: false, trackMix: {}, trackGains: new Map(), role:null
};
const EPS = 1e-6;
const PIANO_ROOM_LEVEL = .24;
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
        else{lastEvent={pitch,start:beat,end:beat+duration,beatInMeasure:beat-measure.startBeat};voiceEvents.push(lastEvent)}
        beat+=duration;
      }
      notesByMeasure[String(measure.number)]=display;
    }
    tracks.push({id:voice.id,label:voice.label,events:voiceEvents,coverage:covered,coveredNumbers,notesByMeasure});
  }
  return {...song, rows, measures, events, tracks, totalBeats:cursor, tempo:song.id==='shisong'?62:numeric(song.tempo,66)};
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
// Score geometry is normalized against the full original cropped image.
const SCORE_HIGHLIGHTS = {"wj-01.webp":{"soprano":[0.028376,0.153607,0.995108,0.309636],"alto":[0.028376,0.364665,0.995108,0.520694],"tenor":[0.028376,0.576241,0.995108,0.73227],"bass":[0.028376,0.799755,0.995108,0.955783]},"wj-02.webp":{"soprano":[0.028376,0.036057,0.995108,0.226122],"alto":[0.028376,0.284452,0.995108,0.474517],"tenor":[0.028376,0.533477,0.995108,0.723542],"bass":[0.028376,0.781873,0.995108,0.971937]},"wj-03.webp":{"soprano":[0.029354,0.0056,0.995108,0.196904],"alto":[0.029354,0.255744,0.995108,0.447048],"tenor":[0.029354,0.506522,0.995108,0.697826],"bass":[0.029354,0.756666,0.995108,0.94797]},"wj-04.webp":{"soprano":[0.028376,0.063856,0.995108,0.242718],"alto":[0.028376,0.302993,0.995108,0.481854],"tenor":[0.028376,0.542683,0.995108,0.721545],"bass":[0.028376,0.78178,0.995108,0.960642]},"wj-05.webp":{"soprano":[0.029354,0.0277,0.995108,0.211034],"alto":[0.029354,0.273509,0.995108,0.456842],"tenor":[0.029354,0.51875,0.995108,0.702083],"bass":[0.029354,0.76395,0.995108,0.947284]},"wj-06.webp":{"soprano":[0.028376,0.033048,0.995108,0.216764],"alto":[0.028376,0.278549,0.995108,0.462265],"tenor":[0.028376,0.524008,0.995108,0.707724],"bass":[0.028376,0.770077,0.995108,0.953793]},"wj-07.webp":{"soprano":[0.029354,0.023585,0.995108,0.206919],"alto":[0.029354,0.271451,0.995108,0.454785],"tenor":[0.029354,0.51875,0.995108,0.702083],"bass":[0.029354,0.766656,0.995108,0.94999]},"wj-08.webp":{"soprano":[0.029354,0.023849,0.995108,0.207565],"alto":[0.029354,0.272105,0.995108,0.455821],"tenor":[0.029354,0.519833,0.995108,0.703549],"bass":[0.029354,0.768089,0.995108,0.951805]},"wj-09.webp":{"soprano":[0.028376,0.028986,0.995108,0.210804],"alto":[0.028376,0.274804,0.995108,0.456622],"tenor":[0.028376,0.520661,0.995108,0.702479],"bass":[0.028376,0.765916,0.995108,0.947734]},"wj-10.webp":{"soprano":[0.028376,0.070195,0.995108,0.245145],"alto":[0.028376,0.305185,0.995108,0.480135],"tenor":[0.028376,0.540755,0.995108,0.715706],"bass":[0.028376,0.775784,0.995108,0.950735]},"wj-11.webp":{"soprano":[0.029354,0.026771,0.995108,0.210487],"alto":[0.029354,0.273282,0.995108,0.456998],"tenor":[0.029354,0.519833,0.995108,0.703549],"bass":[0.029354,0.766344,0.995108,0.95006]},"wj-12.webp":{"soprano":[0.028376,0.027415,0.995108,0.210367],"alto":[0.028376,0.273279,0.995108,0.456231],"tenor":[0.028376,0.519751,0.995108,0.702703],"bass":[0.028376,0.765615,0.995108,0.948567]},"wj-13.webp":{"soprano":[0.028376,0.025615,0.995108,0.208568],"alto":[0.028376,0.272966,0.995108,0.455918],"tenor":[0.028376,0.519751,0.995108,0.702703],"bass":[0.028376,0.767142,0.995108,0.950094]},"wj-14.webp":{"soprano":[0.028376,0.028112,0.995108,0.20881],"alto":[0.028376,0.273043,0.995108,0.453741],"tenor":[0.028376,0.517454,0.995108,0.698152],"bass":[0.028376,0.762385,0.995108,0.943083]},"wj-15.webp":{"soprano":[0.028376,0.028926,0.995108,0.21037],"alto":[0.028376,0.274237,0.995108,0.45568],"tenor":[0.028376,0.519588,0.995108,0.701031],"bass":[0.028376,0.764337,0.995108,0.94578]},"wj-16.webp":{"soprano":[0.028376,0.032387,0.995108,0.215721],"alto":[0.028376,0.276935,0.995108,0.460268],"tenor":[0.028376,0.520833,0.995108,0.704167],"bass":[0.028376,0.765381,0.995108,0.948714]},"wj-17.webp":{"soprano":[0.028376,0.032136,0.995108,0.21547],"alto":[0.028376,0.276769,0.995108,0.460102],"tenor":[0.028376,0.520833,0.995108,0.704167],"bass":[0.028376,0.765466,0.995108,0.948799]},"wj-18.webp":{"soprano":[0.028376,0.032071,0.995108,0.215404],"alto":[0.028376,0.276452,0.995108,0.459786],"tenor":[0.028376,0.520833,0.995108,0.704167],"bass":[0.028376,0.764647,0.995108,0.947981]},"wj-19.webp":{"soprano":[0.028376,0.02713,0.995108,0.209702],"alto":[0.028376,0.274221,0.995108,0.456794],"tenor":[0.028376,0.520747,0.995108,0.70332],"bass":[0.028376,0.767879,0.995108,0.950451]},"wj-20.webp":{"soprano":[0.029354,0.023447,0.995108,0.20602],"alto":[0.029354,0.26972,0.995108,0.452292],"tenor":[0.029354,0.516598,0.995108,0.69917],"bass":[0.029354,0.763475,0.995108,0.946048]},"wj-21.webp":{"soprano":[0.028376,0.028169,0.995108,0.209613],"alto":[0.028376,0.273858,0.995108,0.455302],"tenor":[0.028376,0.519588,0.995108,0.701031],"bass":[0.028376,0.764714,0.995108,0.946158]},"wj-22.webp":{"soprano":[0.028376,0.070557,0.995108,0.247619],"alto":[0.028376,0.304896,0.995108,0.481959],"tenor":[0.028376,0.539235,0.995108,0.716298],"bass":[0.028376,0.773575,0.995108,0.950637]},"ss-01.webp":{"upper":[0.051818,0.029851,0.990909,0.471642],"measures":{"1":[0.051818,0.173182],"2":[0.173182,0.304091],"3":[0.304091,0.47],"4":[0.47,0.617727],"5":[0.617727,0.815455],"6":[0.815455,0.978636]},"lower":[0.051818,0.477612,0.990909,0.967164]},"ss-02.webp":{"upper":[0.051818,0.031847,0.990909,0.477707],"measures":{"7":[0.051818,0.242273],"8":[0.242273,0.375],"9":[0.375,0.552727],"10":[0.552727,0.685909],"11":[0.685909,0.800455],"12":[0.800455,0.978636]},"lower":[0.051818,0.484076,0.990909,0.987261]},"ss-03.webp":{"upper":[0.023636,0.0625,0.990909,0.975],"measures":{"13":[0.023636,0.148182],"14":[0.148182,0.306364],"15":[0.306364,0.414545],"16":[0.414545,0.585455],"17":[0.585455,0.766364],"18":[0.766364,0.978636]}},"ss-04.webp":{"upper":[0.023636,0.068493,0.990909,0.972603],"measures":{"19":[0.023636,0.159091],"20":[0.159091,0.358182],"21":[0.358182,0.466364],"22":[0.466364,0.645909],"23":[0.645909,0.779091],"24":[0.779091,0.978636]}},"ss-05.webp":{"upper":[0.051818,0.035714,0.990909,0.528571],"measures":{"25":[0.051818,0.169545],"26":[0.169545,0.359545],"27":[0.359545,0.489545],"28":[0.489545,0.669091],"29":[0.669091,0.788636],"30":[0.788636,0.978636]},"lower":[0.051818,0.535714,0.990909,0.982143]},"ss-06.webp":{"upper":[0.051818,0.038023,0.990909,0.547529],"measures":{"31":[0.051818,0.22],"32":[0.22,0.444545],"33":[0.444545,0.606818],"34":[0.606818,0.798182],"35":[0.798182,0.978636]},"lower":[0.051818,0.555133,0.990909,0.988593]},"ss-07.webp":{"upper":[0.051818,0.035714,0.990909,0.478571],"measures":{"36":[0.051818,0.232727],"37":[0.232727,0.356818],"38":[0.356818,0.542727],"39":[0.542727,0.679545],"40":[0.679545,0.884545],"41":[0.884545,0.978636]},"lower":[0.051818,0.485714,0.990909,0.971429]},"ss-08.webp":{"upper":[0.051818,0.041322,0.990909,0.561983],"measures":{"42":[0.051818,0.223636],"43":[0.223636,0.344091],"44":[0.344091,0.502727],"45":[0.502727,0.620455],"46":[0.620455,0.819545],"47":[0.819545,0.978636]},"lower":[0.051818,0.570248,0.990909,0.987603]},"ss-09.webp":{"upper":[0.051818,0.043103,0.990909,0.538793],"measures":{"48":[0.051818,0.289545],"49":[0.289545,0.414091],"50":[0.414091,0.609091],"51":[0.609091,0.777273],"52":[0.777273,0.978636]},"lower":[0.051818,0.547414,0.990909,0.987069]},"ss-10.webp":{"upper":[0.051818,0.040984,0.990909,0.540984],"measures":{"53":[0.051818,0.239091],"54":[0.239091,0.35],"55":[0.35,0.580455],"56":[0.580455,0.765],"57":[0.765,0.978636]},"lower":[0.051818,0.54918,0.990909,0.983607]},"ss-11.webp":{"upper":[0.051818,0.042017,0.990909,0.571429],"measures":{"58":[0.051818,0.181818],"59":[0.181818,0.342727],"60":[0.342727,0.522273],"61":[0.522273,0.621818],"62":[0.621818,0.794091],"63":[0.794091,0.978636]},"lower":[0.051818,0.579832,0.990909,0.987395]},"ss-12.webp":{"upper":[0.051818,0.039216,0.990909,0.6],"measures":{"64":[0.051818,0.253636],"65":[0.253636,0.408182],"66":[0.408182,0.55],"67":[0.55,0.673636],"68":[0.673636,0.885455],"69":[0.885455,0.978636]},"lower":[0.051818,0.607843,0.990909,0.988235]},"ss-13.webp":{"upper":[0.051818,0.040816,0.990909,0.571429],"measures":{"70":[0.051818,0.247727],"71":[0.247727,0.444545],"72":[0.444545,0.603636],"73":[0.603636,0.775909],"74":[0.775909,0.978636]},"lower":[0.051818,0.579592,0.990909,0.987755]},"ss-14.webp":{"upper":[0.051818,0.039216,0.990909,0.623529],"measures":{"75":[0.051818,0.186364],"76":[0.186364,0.35],"77":[0.35,0.449545],"78":[0.449545,0.64],"79":[0.64,0.790455],"80":[0.790455,0.978636]},"lower":[0.051818,0.631373,0.990909,0.988235]},"ss-15.webp":{"upper":[0.051818,0.042553,0.990909,0.553191],"measures":{"81":[0.051818,0.216364],"82":[0.216364,0.392727],"83":[0.392727,0.582727],"84":[0.582727,0.785455],"85":[0.785455,0.978636]},"lower":[0.051818,0.561702,0.990909,0.987234]},"ss-16.webp":{"upper":[0.051818,0.039526,0.990909,0.529644],"measures":{"86":[0.051818,0.231364],"87":[0.231364,0.394545],"88":[0.394545,0.596364],"89":[0.596364,0.772273],"90":[0.772273,0.978636]},"lower":[0.051818,0.537549,0.990909,0.988142]},"ss-17.webp":{"upper":[0.051818,0.040984,0.990909,0.540984],"measures":{"91":[0.051818,0.202273],"92":[0.202273,0.433636],"93":[0.433636,0.553636],"94":[0.553636,0.706364],"95":[0.706364,0.826364],"96":[0.826364,0.978636]},"lower":[0.051818,0.54918,0.990909,0.991803]},"ss-18.webp":{"upper":[0.023636,0.060606,0.990909,0.975758],"measures":{"97":[0.023636,0.263636],"98":[0.263636,0.507727],"99":[0.507727,0.738182],"100":[0.738182,0.978636]}},"ss-19.webp":{"upper":[0.051818,0.041841,0.990909,0.552301],"measures":{"101":[0.051818,0.312727],"102":[0.312727,0.448182],"103":[0.448182,0.661364],"104":[0.661364,0.783182],"105":[0.783182,0.978636]},"lower":[0.051818,0.560669,0.990909,0.987448]},"ss-20.webp":{"upper":[0.051818,0.04,0.990909,0.592],"measures":{"106":[0.051818,0.210909],"107":[0.210909,0.450909],"108":[0.450909,0.58],"109":[0.58,0.799545],"110":[0.799545,0.978636]},"lower":[0.051818,0.6,0.990909,0.988]},"ss-21.webp":{"upper":[0.051818,0.041841,0.990909,0.585774],"measures":{"111":[0.051818,0.222727],"112":[0.222727,0.371818],"113":[0.371818,0.584091],"114":[0.584091,0.769091],"115":[0.769091,0.978636]},"lower":[0.051818,0.594142,0.990909,0.987448]},"ss-22.webp":{"upper":[0.051818,0.029326,0.990909,0.56305],"measures":{"116":[0.051818,0.236364],"117":[0.236364,0.432727],"118":[0.432727,0.605909],"119":[0.605909,0.823636],"120":[0.823636,0.978636]},"lower":[0.051818,0.568915,0.990909,0.991202],"divisi116":{"upper":[0.051818,0.16129,0.236364,0.296188],"lower":[0.051818,0.302053,0.236364,0.451613]}},"ss-23.webp":{"upper":[0.051818,0.040486,0.990909,0.566802],"measures":{"121":[0.051818,0.313182],"122":[0.313182,0.526818],"123":[0.526818,0.808182],"124":[0.808182,0.978636]},"lower":[0.051818,0.574899,0.990909,0.987854]},"ss-24.webp":{"upper":[0.051818,0.028986,0.990909,0.521739],"measures":{"125":[0.051818,0.279091],"126":[0.279091,0.459091],"127":[0.459091,0.696364],"128":[0.696364,0.833636],"129":[0.833636,0.976364]},"lower":[0.051818,0.527536,0.990909,0.921739]}};
function shisongStaff(role,n){
 if(n<=17||n>=92&&n<=94)return role==='tenor'?'lower':role==='bass'?'upper':null;
 if(n<=41)return role==='soprano'?'upper':role==='alto'?'lower':null;
 if(n<=91)return role==='tenor'||role==='bass'?'lower':'upper';
 if(n<=100)return null;
 if(n===116)return role==='tenor'?'divisiLower':role==='soprano'?'divisiUpper':role==='bass'?'lower':null;
 return role==='tenor'?'upper':role==='bass'?'lower':null;
}
function addScoreHighlights(host,row,song,role){
 const g=SCORE_HIGHLIGHTS[row.image?.split('/').at(-1)];
 if(!g)return;
 const boxes=[];
 if(song.id==='wanjiang'){
  const b=g[role];if(b)boxes.push(b);
 }else{
  for(const m of row.measures){
   const n=Number(m.number),staff=shisongStaff(role,n),range=g.measures?.[String(n)];
   if(!staff||!range)continue;
   const b=staff==='divisiLower'?g.divisi116?.lower:staff==='divisiUpper'?g.divisi116?.upper:g[staff];
   if(!b)continue;
   const box=[Math.max(b[0],range[0]),b[1],Math.min(b[2],range[1]),b[3]];
   if(box[2]>box[0]&&box[3]>box[1])boxes.push(box);
  }
 }
 for(const [x0,y0,x1,y1] of boxes){
  if(![x0,y0,x1,y1].every(Number.isFinite))continue;
  const overlay=create('span','score-highlight');overlay.setAttribute('aria-hidden','true');
  Object.assign(overlay.style,{left:(100*x0)+'%',top:(100*y0)+'%',width:(100*(x1-x0))+'%',height:(100*(y1-y0))+'%'});
  host.append(overlay);
 }
}
function renderScore() {
  const song=state.song;
  $('song-title').textContent=song.title;
  $('song-part').textContent=ROLE_LABELS[state.role]+' · 我的声部';
  let desc=song.description || '按原谱逐行与逐小节练习。';
  if (song.title.includes('十送') && !/第二声部/.test(desc)) desc+=' 暂按第二声部与 62 BPM 制作，原谱未标注男高音与精确速度。';
  $('song-description').textContent=song.id==='shisong'?'1–17 男声引子，18–41 女声，42–91 男生第二行、女生第一行，92–100 待确认。101 起男高第一行、男低第二行，第116小节男高唱第一行分声的下音、女高唱上音。':desc;
  $('score-role-hint').textContent='小节下方数字与谱面蓝色底纹均按'+ROLE_LABELS[state.role]+'显示；本声部未演唱的段落不标蓝。';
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
      const wrap=create('span','score-image-wrap');wrap.append(image);addScoreHighlights(wrap,row,song,state.role);preview.append(wrap);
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
  $('mix-role-hint').textContent='当前：'+ROLE_LABELS[state.role]+' · 默认全声部混音，你的声部为125%，其他10%。';
  for(const gain of state.trackGains.values()){try{gain.disconnect()}catch{}}
  state.trackMix={};state.trackGains=new Map();
  for(const track of state.song.tracks){
    const isTenor=track.id===state.role,available=track.coverage>0;
    state.trackMix[track.id]={enabled:available,level:isTenor?1.25:.1};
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

}

function pianoRoomImpulse(ctx) {
  const rate=ctx.sampleRate;
  const impulse=ctx.createBuffer(2,Math.round(rate*.34),rate);
  const reflections=[[[.017,.25],[.032,.17],[.047,-.13],[.061,.09]],
    [[.022,.23],[.035,-.18],[.050,.13],[.067,.08]]];
  for (const [channel,taps] of reflections.entries()) {
    const samples=impulse.getChannelData(channel);
    let seed=2719+channel*37489;
    let filtered=0;
    const diffuseStart=Math.round(rate*.048);
    const smoothing=1-Math.exp(-2*Math.PI*1750/rate);
    for (let i=diffuseStart;i<samples.length;i++) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      filtered+=smoothing*((seed/2147483648-1)-filtered);
      const time=(i-diffuseStart)/rate;
      const fadeIn=Math.min(1,time/.012);
      samples[i]=.032*filtered*fadeIn*Math.exp(-19*time);
    }
    for (const [delay,level] of taps) samples[Math.round(delay*rate)]+=level;
  }
  return impulse;
}

function connectPianoOutput(ctx) {
  const master=ctx.createGain();
  master.gain.value=.80;
  const warmth=ctx.createBiquadFilter();
  warmth.type='highshelf';
  warmth.frequency.value=2350;
  warmth.gain.value=-2.5;

  const room=ctx.createConvolver();
  room.normalize=false;
  room.buffer=pianoRoomImpulse(ctx);
  const roomTone=ctx.createBiquadFilter();
  roomTone.type='lowpass';
  roomTone.frequency.value=4100;
  roomTone.Q.value=.55;
  const roomLevel=ctx.createGain();
  roomLevel.gain.value=PIANO_ROOM_LEVEL;

  const compressor=ctx.createDynamicsCompressor();
  compressor.threshold.value=-17;
  compressor.knee.value=14;
  compressor.ratio.value=3;
  compressor.attack.value=.012;
  compressor.release.value=.17;

  // Catch coincident attacks when several mixer tracks are turned all the way up.
  const limiter=ctx.createDynamicsCompressor();
  limiter.threshold.value=-3;
  limiter.knee.value=0;
  limiter.ratio.value=20;
  limiter.attack.value=.001;
  limiter.release.value=.06;

  master.connect(warmth);
  warmth.connect(compressor);
  warmth.connect(room).connect(roomTone).connect(roomLevel).connect(compressor);
  compressor.connect(limiter).connect(ctx.destination);
  return {master,roomLevel};
}

async function ensureAudio() {
  if (!state.audio) {
    const AudioContext=window.AudioContext||window.webkitAudioContext;
    if (!AudioContext) throw new Error('当前浏览器不支持实时音频播放。');
    const ctx=new AudioContext();
    const {master,roomLevel}=connectPianoOutput(ctx);
    state.audio=ctx;state.master=master;state.roomLevel=roomLevel;
  }
  const resume=state.audio.state==='running' ? Promise.resolve() : state.audio.resume();
  await Promise.all([resume,loadPianoSamples(state.audio)]);
  for(const t of state.song.tracks)ensureTrackGain(t.id);
  return state.audio;
}

async function loadPianoSamples(ctx) {
  if (state.pianoSamples) return;
  if (!state.pianoLoad) {
    const pitches=new Set();
    for (const song of state.songs) {
      for (const track of song.tracks) {
        for (const {pitch} of track.events) {
          if (pitch!=null) pitches.add(pitch);
        }
      }
    }
    state.pianoLoad=Promise.all([...pitches].map(async pitch=>{
      const response=await fetch(`./assets/steinway-mf/${pitch}.mp3`);
      if (!response.ok) throw new Error('缺少琴键录音 '+noteName(pitch));
      const bytes=await response.arrayBuffer();
      return [pitch,await ctx.decodeAudioData(bytes)];
    })).then(samples=>{
      state.pianoSamples=new Map(samples);
    }).finally(()=>{
      state.pianoLoad=null;
    });
  }
  await state.pianoLoad;
}

function pianoArticulation(event,previous,next) {
  const beat=event.beatInMeasure;
  const onBeat=Math.abs(beat-Math.round(beat))<EPS;
  const accent=onBeat ? 1+(beat<EPS ? .06 : 0) : .93;
  const duration=event.end-event.start;
  const phraseEntry=!previous || previous.pitch==null || event.start-previous.end>EPS;
  const connected=next && next.pitch!=null && Math.abs(next.start-event.end)<EPS;
  const repeating=connected && next.pitch===event.pitch;
  return {
    level:.85*accent*(.92+.08*Math.min(1,duration))*(phraseEntry ? 1.025 : 1),
    release:connected ? (repeating ? .024 : .047) : .055
  };
}

function pianoTone(pitch,when,length,trackId,articulation) {
  if (pitch==null || length<=EPS || !state.pianoSamples) return;
  const ctx=state.audio;
  const source=ctx.createBufferSource();
  const gain=ctx.createGain();
  const voice={source,gain,when};
  const end=when+Math.max(.015,length);
  const releaseEnd=end+articulation.release*6;

  source.buffer=state.pianoSamples.get(pitch);
  // The recording supplies the hammer attack and decay. The envelope shapes touch and note-off.
  gain.gain.setValueAtTime(.0001,when);
  gain.gain.linearRampToValueAtTime(articulation.level,when+Math.min(.008,length*.2));
  gain.gain.setTargetAtTime(0,end,articulation.release);
  source.connect(gain);
  gain.connect(ensureTrackGain(trackId));
  source.onended=()=>{
    state.voices.delete(voice);
    source.disconnect();
    gain.disconnect();
  };
  state.voices.add(voice);
  source.start(when);
  source.stop(releaseEnd);
}
function silenceVoices() {
  if (!state.audio) return;
  const t=state.audio.currentTime;
  if (state.roomLevel && (state.playback || state.voices.size)) {
    const roomGain=state.roomLevel.gain;
    if (roomGain.cancelAndHoldAtTime) roomGain.cancelAndHoldAtTime(t);
    else roomGain.cancelScheduledValues(t);
    roomGain.setTargetAtTime(0,t,.012);
    roomGain.setTargetAtTime(PIANO_ROOM_LEVEL,t+.16,.045);
  }
  for (const {source,gain,when} of state.voices) {
    if (when>t) {
      source.stop(t);
      continue;
    }
    if (gain.gain.cancelAndHoldAtTime) gain.gain.cancelAndHoldAtTime(t);
    else gain.gain.cancelScheduledValues(t);
    gain.gain.setTargetAtTime(.0001,t,.006);
    source.stop(t+.03);
  }
  state.voices.clear();
}
function clearSchedule(stopVoices=true) {
  clearInterval(state.timer);state.timer=0;
  cancelAnimationFrame(state.raf);state.raf=0;
  if(stopVoices) silenceVoices();
  state.playback=null;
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
      const index=cycle.indices[t];
      const event=events[index];
      if (event.start>=pb.selection.end-EPS) {cycle.indices[t]=events.length;break;}
      const start=Math.max(cycle.fromBeat,event.start),end=Math.min(pb.selection.end,event.end);
      const when=cycle.fromTime+(start-cycle.fromBeat)*beatSec;
      if (when>horizon) break;
      cycle.indices[t]++;
      if (end<=start+EPS || event.pitch==null) continue;
      const late=Math.max(0,now-when);
      const length=(end-start)*beatSec-late;
      if (length>.015) {
        const articulation=pianoArticulation(event,events[index-1],events[index+1]);
        pianoTone(event.pitch,Math.max(when,now+.006),length,track.id,articulation);
      }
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
  state.position=state.selection.end;clearSchedule(false);updateUI();
}
async function beginPlayback(beat) {
  if(!state.selection || state.selection.end-state.selection.start<=EPS) return;
  stopPlayback();
  const request=++state.requestId;state.pending=true;
  const selection={...state.selection};
  beat=Math.max(selection.start,Math.min(beat,selection.end));
  if(beat>=selection.end-EPS)beat=selection.start;
  state.position=beat;
  updateUI();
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
  const fullPlaying=(playing||state.pending)&&sel.type==='all';
  $('play-all').setAttribute('aria-pressed',String(fullPlaying));
  $('full-play-symbol').textContent=fullPlaying?'■':'▶';$('full-play-label').textContent=fullPlaying?'停止完整播放':'完整播放';
  const pos=Math.max(sel.start,Math.min(sel.end,state.position));
  const width=Math.max(EPS,sel.end-sel.start),ratio=(pos-sel.start)/width;
  for (const button of [$('play'),$('mini-play')]) {
    const current=state.pending?'取消播放':playing?'暂停':'播放';
    if(button.getAttribute('aria-label')!==current){
      button.setAttribute('aria-label',current);button.querySelector('svg').innerHTML=playing||state.pending?PAUSE_ICON:PLAY_ICON;
    }
  }
  $('status-dot').classList.toggle('playing',playing);
  $('status-text').textContent=state.pending?'正在准备钢琴音色…':playing?'正在播放':ratio>=.999?'播放完毕':ratio>0.001?'已暂停':'准备播放';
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
  $('mini-status').textContent=(state.pending?'准备音色中':playing?'播放中':'已就绪')+' · 小节 '+(measure?.number??'—')+' · '+state.bpm+' BPM';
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
      const response=await fetch('./assets/scores.json?v=roles7');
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
