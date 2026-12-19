(() => {
'use strict';
if (window.ArmenianBlotLayoutEditor) return;
const isOnline = !!document.getElementById('gamePanel');
const layoutBaseKey = 'armenianBlotLayout:v1:' + (isOnline ? 'online' : 'local');
let storageKey = layoutBaseKey + (matchMedia('(orientation:landscape)').matches ? ':landscape' : ':portrait');
const localTargets = [
  ['table','Игровой стол','#table'],
  ['seat0','Твой блок игрока','#seat0'],
  ['seat1','Левый игрок','#seat1'],
  ['seat2','Верхний игрок','#seat2'],
  ['seat3','Правый игрок','#seat3'],
  ['points','Облако очков','#roundCloud'],
  ['status','Сообщение хода','#status'],
  ['declarations','Объявления: терц / 50 / 100','#declarationBoard'],
  ['opponents','Карты соперников','#opponentHands'],
  ['trick','Центр взятки и сыгранные карты','#trick'],
  ['auction','Панель базара','#auctionPanel'],
  ['hand','Твои 8 карт','#hand'],
  ['actions','Кнопки действий','#actions'],
  ['bottom','Нижняя игровая полоса','#bottom']
];
const onlineTargets = [
  ['board','Игровое поле','#gamePanel'],
  ['felt','Зелёное сукно с ковром','#armenianFelt'],
  ['seat0','Твой блок игрока','#gamePlayers .seat.p0'],
  ['seat1','Левый игрок','#gamePlayers .seat.p1'],
  ['seat2','Верхний игрок','#gamePlayers .seat.p2'],
  ['seat3','Правый игрок','#gamePlayers .seat.p3'],
  ['points','Облако очков и взяток','#livePointsCloud'],
  ['score','Счёт партии и раунда','#gameScoreRow'],
  ['trump','Индикатор козыря','#trumpIndicator'],
  ['status','Сообщение хода','#gameStatus'],
  ['announcements','Объявления комбинаций','#announcements'],
  ['trick','Центр взятки и сыгранные карты','#gameTrick'],
  ['auction','Панель базара','#auctionControls'],
  ['contra','Кнопки контры','#specialControls'],
  ['capot','Кнопка капута','#capotControls'],
  ['hand','Твои 8 карт','#playerHand']
];
const handCardTargets=Array.from({length:8},(_,i)=>[
 'handCard'+(i+1),'Карта в руке №'+(i+1),
 (isOnline?'#playerHand .playingCard:nth-child(':'#hand .card:nth-child(')+(i+1)+')'
]);
const trickCardTargets=Array.from({length:4},(_,i)=>[
 'trickCard'+(i+1),'Место карты во взятке №'+(i+1),
 (isOnline?'#gameTrick > :nth-child(':'#trick > :nth-child(')+(i+1)+')'
]);
const defs = [...(isOnline ? onlineTargets : localTargets),...handCardTargets,...trickCardTargets]
 .map(([key,label,selector])=>({key,label,selector}));
const state = {};
let active = false, collapsed = false, selectedKey = isOnline ? 'board' : 'table', dragging = null;
const $ = id => document.getElementById(id);
const root = document.createElement('div');
root.innerHTML =
 '<div class="abl-layout-panel abl-layout-hidden" id="ablLayoutPanel" role="dialog" aria-label="Настройка расположения стола">' +
 ' <div class="abl-head"><h3>📐 Расстановка стола</h3><button type="button" class="secondary" id="ablCollapse">Свернуть</button></div>' +
 ' <p>Выбери элемент списка, затем перетаскивай его пальцем прямо на столе. Настройки для вертикального и горизонтального экрана сохраняются отдельно.</p>' +
 ' <label for="ablTargetSelect" style="font-size:12px;font-weight:800">Какой элемент меняем</label>' +
 ' <select id="ablTargetSelect"></select>' +
 ' <div class="abl-control"><label for="ablX">Влево / вправо</label><output id="ablXValue">0</output><input id="ablX" type="range" min="-35" max="35" step="0.5" value="0"></div>' +
 ' <div class="abl-control"><label for="ablY">Вверх / вниз</label><output id="ablYValue">0</output><input id="ablY" type="range" min="-35" max="35" step="0.5" value="0"></div>' +
 ' <div class="abl-control"><label for="ablW">Ширина элемента</label><output id="ablWValue">100%</output><input id="ablW" type="range" min="50" max="180" step="1" value="100"></div>' +
 ' <div class="abl-control"><label for="ablH">Высота элемента</label><output id="ablHValue">100%</output><input id="ablH" type="range" min="50" max="180" step="1" value="100"></div>' +
 ' <div class="abl-control"><label for="ablR">Поворот элемента</label><output id="ablRValue">0°</output><input id="ablR" type="range" min="-180" max="180" step="1" value="0"></div>' +
 ' <div class="abl-control"><label for="ablZ">Слой (выше / ниже)</label><output id="ablZValue">Авто</output><input id="ablZ" type="range" min="-5" max="50" step="1" value="0"></div>' +
 ' <div class="abl-buttons">' +
 '  <button type="button" id="ablSave">Сохранить на телефоне</button>' +
 '  <button type="button" class="secondary" id="ablResetSelected">Сбросить элемент</button>' +
 '  <button type="button" class="secondary" id="ablReset">Сбросить всё</button>' +
 '  <button type="button" class="secondary" id="ablDone">Готово</button>' +
 ' </div>' +
 ' <p class="abl-hint">Настройки сохраняются только в этом браузере на твоём устройстве. Во время настройки ходы временно отключены, чтобы случайно не сыграть карту.</p>' +
 '</div>' +
 '<button type="button" class="abl-layout-fab abl-layout-hidden" id="ablLayoutFab">📐 Настройка</button>';
while (root.firstChild) document.body.appendChild(root.firstChild);
const panel = $('ablLayoutPanel'), fab = $('ablLayoutFab'), select = $('ablTargetSelect');
function cleanNumber(value,min,max,fallback){const n=Number(value);return Number.isFinite(n)?Math.max(min,Math.min(max,n)):fallback;}
function getElement(key){const def=defs.find(x=>x.key===key);return def?document.querySelector(def.selector):null;}
function defaultEntry(){return {x:0,y:0,w:100,h:100,r:0,z:0};}
function readState(){
 try{
  const saved=JSON.parse(localStorage.getItem(storageKey)||'{}');
  defs.forEach(d=>{
   const v=saved&&saved[d.key]?saved[d.key]:{};
   state[d.key]={
    x:cleanNumber(v.x,-35,35,0),
    y:cleanNumber(v.y,-35,35,0),
    w:cleanNumber(v.w,50,180,100),
    h:cleanNumber(v.h,50,180,100),
    r:cleanNumber(v.r,-180,180,0),
    z:cleanNumber(v.z,-5,50,0)
   };
  });
 }catch(_e){defs.forEach(d=>state[d.key]=defaultEntry());}
}
function applyOne(key){
 const el=getElement(key),v=state[key];
 if(!el||!v)return;
 el.style.setProperty('--abl-layout-x',String(v.x));
 el.style.setProperty('--abl-layout-y',String(v.y));
 el.style.setProperty('--abl-layout-w',String(v.w/100));
 el.style.setProperty('--abl-layout-h',String(v.h/100));
 el.style.translate = v.x.toFixed(2)+'vw '+v.y.toFixed(2)+'vh';
 el.style.scale = (v.w/100).toFixed(3)+' '+(v.h/100).toFixed(3);
 el.style.rotate = v.r+'deg';
 el.style.zIndex = v.z===0?'':String(v.z);
}
function applyAll(){defs.forEach(d=>applyOne(d.key));}
function setSelection(key){
 if(!defs.some(d=>d.key===key))return;
 selectedKey=key;
 document.querySelectorAll('.abl-layout-selected').forEach(el=>el.classList.remove('abl-layout-selected'));
 const el=getElement(key);
 if(el){el.dataset.ablLayoutKey=key;el.classList.add('abl-layout-selected');}
 select.value=key;
 updateSliders();
}
function updateSliders(){
 const v=state[selectedKey]||defaultEntry();
 $('ablX').value=String(v.x);$('ablY').value=String(v.y);
 $('ablW').value=String(v.w);$('ablH').value=String(v.h);
 $('ablXValue').textContent=(v.x>0?'+':'')+v.x.toFixed(1)+'vw';
 $('ablYValue').textContent=(v.y>0?'+':'')+v.y.toFixed(1)+'vh';
 $('ablWValue').textContent=Math.round(v.w)+'%';
 $('ablHValue').textContent=Math.round(v.h)+'%';
 $('ablR').value=String(v.r);
 $('ablRValue').textContent=Math.round(v.r)+'°';
 $('ablZ').value=String(v.z);
 $('ablZValue').textContent=v.z===0?'Авто':String(v.z);
}
function refreshTargets(){
 defs.forEach(d=>{
  const el=getElement(d.key);
  if(el){el.dataset.ablLayoutKey=d.key;applyOne(d.key);}
 });
 const previous=selectedKey;
 select.innerHTML='';
 defs.forEach(d=>{
  const el=getElement(d.key);
  if(!el)return;
  const option=document.createElement('option');
  option.value=d.key;option.textContent=d.label;
  select.appendChild(option);
 });
 if(!getElement(selectedKey)||!Array.from(select.options).some(o=>o.value===selectedKey)){
  selectedKey=select.options[0]?.value||'';
 }
 if(selectedKey)setSelection(selectedKey);
}
function applyField(field,value){
 if(!state[selectedKey])state[selectedKey]=defaultEntry();
 if(field==='x'||field==='y')state[selectedKey][field]=cleanNumber(value,-35,35,0);
 else if(field==='w'||field==='h')state[selectedKey][field]=cleanNumber(value,50,180,100);
 else if(field==='r')state[selectedKey].r=cleanNumber(value,-180,180,0);
 else state[selectedKey].z=cleanNumber(value,-5,50,0);
 applyOne(selectedKey);updateSliders();
}
function save(){
 try{localStorage.setItem(storageKey,JSON.stringify(state));}
 catch(_e){alert('Не удалось сохранить настройки. Проверь свободное место в браузере.');return;}
 $('ablSave').textContent='Сохранено ✓';
 setTimeout(()=>{if($('ablSave'))$('ablSave').textContent='Сохранить на телефоне';},1500);
}
function open(){
 refreshTargets();
 active=true;collapsed=false;
 document.body.classList.add('abl-layout-active');
 panel.classList.remove('abl-layout-hidden');
 panel.classList.remove('abl-collapsed');
 fab.classList.add('abl-layout-hidden');
 refreshTargets();
}
function close(){
 save();
 active=false;collapsed=false;dragging=null;
 document.body.classList.remove('abl-layout-active');
 document.querySelectorAll('.abl-layout-selected').forEach(el=>el.classList.remove('abl-layout-selected'));
 panel.classList.add('abl-layout-hidden');
 fab.classList.add('abl-layout-hidden');
}
function collapse(){
 collapsed=true;panel.classList.add('abl-layout-hidden');fab.classList.remove('abl-layout-hidden');
}
function expand(){collapsed=false;fab.classList.add('abl-layout-hidden');panel.classList.remove('abl-layout-hidden');refreshTargets();}
function resetSelected(){
 state[selectedKey]=defaultEntry();
 applyOne(selectedKey);updateSliders();save();
 $('ablResetSelected').textContent='Элемент сброшен ✓';
 setTimeout(()=>{if($('ablResetSelected'))$('ablResetSelected').textContent='Сбросить элемент';},1300);
}
function reset(){
 defs.forEach(d=>state[d.key]=defaultEntry());
 applyAll();setSelection(selectedKey);
 try{localStorage.removeItem(storageKey);}catch(_e){}
 $('ablReset').textContent='Сброшено ✓';
 setTimeout(()=>{if($('ablReset'))$('ablReset').textContent='Сбросить всё';},1300);
}
function onSlider(id,field){$(id).addEventListener('input',e=>applyField(field,e.target.value));}
select.addEventListener('change',()=>setSelection(select.value));
onSlider('ablX','x');onSlider('ablY','y');onSlider('ablW','w');onSlider('ablH','h');onSlider('ablR','r');onSlider('ablZ','z');
$('ablSave').addEventListener('click',save);
$('ablReset').addEventListener('click',reset);
$('ablResetSelected').addEventListener('click',resetSelected);
$('ablDone').addEventListener('click',close);
$('ablCollapse').addEventListener('click',collapse);
fab.addEventListener('click',expand);

function beginDrag(e,key,el){
 if(key!==selectedKey||!el||e.button!==undefined&&e.button!==0)return;
 e.preventDefault();e.stopImmediatePropagation();
 const v=state[key]||defaultEntry();
 dragging={key,element:el,pointerId:e.pointerId,startX:e.clientX,startY:e.clientY,baseX:v.x,baseY:v.y};
 try{el.setPointerCapture(e.pointerId);}catch(_e){}
}
document.addEventListener('pointerdown',e=>{
 if(!active)return;
 if(e.target.closest('.abl-layout-panel,.abl-layout-fab'))return;
 const gameArea=e.target.closest('#table,#bottom,#gamePanel');
 if(!gameArea)return;
 e.preventDefault();e.stopImmediatePropagation();
 const marked=e.target.closest('[data-abl-layout-key]');
 if(!marked)return;
 const key=marked.dataset.ablLayoutKey;
 if(key!==selectedKey)setSelection(key);
 beginDrag(e,key,marked);
},true);
window.addEventListener('pointermove',e=>{
 if(!active||!dragging||e.pointerId!==dragging.pointerId)return;
 const v=state[dragging.key];
 v.x=cleanNumber(dragging.baseX+(e.clientX-dragging.startX)/Math.max(1,innerWidth)*100,-35,35,0);
 v.y=cleanNumber(dragging.baseY+(e.clientY-dragging.startY)/Math.max(1,innerHeight)*100,-35,35,0);
 applyOne(dragging.key);updateSliders();
});
function endDrag(e){if(dragging&&(!e||e.pointerId===undefined||e.pointerId===dragging.pointerId))dragging=null;}
window.addEventListener('pointerup',endDrag);
window.addEventListener('pointercancel',endDrag);
window.addEventListener('orientationchange',()=>{
 setTimeout(()=>{
  storageKey=layoutBaseKey+(matchMedia('(orientation:landscape)').matches?':landscape':':portrait');
  readState();applyAll();if(active)refreshTargets();
 },120);
});
readState();applyAll();
const layoutRoot=isOnline?$('gamePanel'):$('app');
if(layoutRoot&&typeof MutationObserver!=='undefined'){
 const layoutObserver=new MutationObserver(()=>{
  defs.forEach(d=>{
   const el=getElement(d.key);
   if(el){el.dataset.ablLayoutKey=d.key;applyOne(d.key);}
  });
  if(active)refreshTargets();
 });
 layoutObserver.observe(layoutRoot,{childList:true,subtree:true});
}
window.ArmenianBlotLayoutEditor={open,close,refreshTargets,isOnline};
if(isOnline){
 const titleRow=$('gameTitleRow');
 if(titleRow&&!$('layoutEditBtnOnline')){
  const button=document.createElement('button');
  button.type='button';button.id='layoutEditBtnOnline';button.className='secondary';
  button.textContent='📐';
  button.title='Настроить расстановку стола';
  button.addEventListener('click',open);
  const back=$('backRoom');
  titleRow.insertBefore(button,back||null);
 }
}else{
 const settingsButton=$('settingsBtn');
 if(settingsButton&&!$('layoutEditBtnLocal')){
  const button=document.createElement('button');
  button.type='button';button.id='layoutEditBtnLocal';button.className='smallbtn';
  button.textContent='📐';
  button.title='Настроить расстановку стола';
  button.setAttribute('aria-label','Открыть конструктор расстановки стола');
  button.addEventListener('click',open);
  settingsButton.parentNode.insertBefore(button,settingsButton);
 }
}
document.addEventListener('visibilitychange',()=>{if(document.hidden&&dragging)dragging=null;});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&active)close();});
})();