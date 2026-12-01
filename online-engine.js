'use strict';
const GameRules = require('./game-rules');
const SUITS = ['♠','♥','♦','♣'];
const RANKS = ['7','8','9','10','J','Q','K','A'];
const team = seat => seat % 2;
const shuffle = a => { for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];} return a; };
function makeDeck(){return shuffle(SUITS.flatMap(s=>RANKS.map(r=>({s,r}))));}
function cardKey(c){return c.s+c.r;}
function rankValue(c,g){return (!g.boy&&c.s===g.trump?['7','8','Q','K','10','A','9','J']:RANKS).indexOf(c.r);}
function cardPoints(c,g){if(g.boy)return ({A:19,'10':10,K:4,Q:3,J:2})[c.r]||0;if(c.s===g.trump)return ({J:20,'9':14,A:11,'10':10,K:4,Q:3})[c.r]||0;return ({A:11,'10':10,K:4,Q:3,J:2})[c.r]||0;}
function beats(a,b,g){const lead=g.trick[0].card.s;const cat=x=>!g.boy&&x.card.s===g.trump?2:x.card.s===lead?1:0;const ac=cat(a),bc=cat(b);return ac!==bc?ac>bc:ac!==0&&rankValue(a.card,g)>rankValue(b.card,g);}
function legalCards(g,seat){
 const h=g.hands[seat];if(!g.trick.length)return h.slice();
 const lead=g.trick[0].card.s,follow=h.filter(c=>c.s===lead);
 let top=g.trick[0];for(const p of g.trick.slice(1))if(beats(p,top,g))top=p;
 const partner=team(top.seat)===team(seat);
 if(!g.boy&&lead===g.trump&&follow.length){const higher=follow.filter(c=>rankValue(c,g)>rankValue(top.card,g));return higher.length?higher:follow;}
 if(follow.length)return follow;
 if(g.boy)return h.slice();
 const tr=h.filter(c=>c.s===g.trump);if(!tr.length||partner)return h.slice();
 if(top.card.s===g.trump){const higher=tr.filter(c=>rankValue(c,g)>rankValue(top.card,g));return higher.length?higher:tr;}
 return tr;
}
function makeGame(room){
 const dealer=room.dealer??-1, nextDealer=(dealer+1)%4, deck=makeDeck(),hands=[[],[],[],[]];
 for(let i=0;i<8;i++)for(let p=0;p<4;p++)hands[p].push(deck.pop());
 for(const h of hands)h.sort((a,b)=>SUITS.indexOf(a.s)-SUITS.indexOf(b.s)||RANKS.indexOf(a.r)-RANKS.indexOf(b.r));
 return {phase:'bazaar',dealer:nextDealer,hands,turn:nextDealer,bid:0,bidder:-1,bidTeam:-1,trump:'♠',boy:false,openingBid:null,passes:0,contra:0,trick:[],trickNo:0,leader:nextDealer,announcements:[],announcedSeats:[],points:[0,0],tricks:[0,0],scores:room.scores||[0,0],target:[51,101,151].includes(Number(room.targetScore))?Number(room.targetScore):101,lastMessage:'Карты розданы. Базар начинается с 8.',revision:1};
}
function canSpecialRaise(g,seat){
 if(g.phase!=='bazaar'||seat!==g.turn||!g.openingBid||!g.openingBid.trump)return false;
 const holdsNine=g.hands[seat].some(c=>c.s===g.openingBid.trump&&c.r==='9');
 if(!holdsNine)return false;
 const partnerTeam=g.openingBid.seat%2;
 if(seat%2!==partnerTeam)return false;
 if(g.bid===8&&!g.boy&&g.bidder===g.openingBid.seat)return seat!==g.openingBid.seat;
 return g.bid===9&&g.boy&&g.bidder%2!==partnerTeam;
}
function publicState(g,seat,players){
 return {announcements:g.announcements||[],canSpecialRaise:canSpecialRaise(g,seat),phase:g.phase,dealer:g.dealer,turn:g.turn,bid:g.bid,bidder:g.bidder,bidTeam:g.bidTeam,trump:g.trump,boy:g.boy,passes:g.passes,contra:g.contra,trick:g.trick.map(x=>({seat:x.seat,card:x.card})),trickNo:g.trickNo,leader:g.leader,points:g.points,tricks:g.tricks,scores:g.scores,target:g.target,lastMessage:g.lastMessage,revision:g.revision,hand:g.hands[seat],counts:g.hands.map(h=>h.length),players};
}
function calculateComboBonuses(g){
 const ordinary=[[],[]],blot=[0,0],best=[null,null],bestPlayer=[-1,-1];
 for(const entry of g.announcements||[]){
  const t=team(entry.seat);
  for(const combo of entry.combos||[]){
   if(combo.kind==='blot'){blot[t]+=2;continue;}
   ordinary[t].push(combo);
   const cmp=best[t]?GameRules.compareCombo(combo,best[t],g):1;
   const order=(entry.seat-(g.dealer+1)+4)%4;
   const oldOrder=bestPlayer[t]<0?99:(bestPlayer[t]-(g.dealer+1)+4)%4;
   if(cmp>0||(cmp===0&&order<oldOrder)){best[t]=combo;bestPlayer[t]=entry.seat;}
  }
 }
 let winningCombo=-1;
 if(best[0]&&best[1]){
  const cmp=GameRules.compareCombo(best[0],best[1],g);
  winningCombo=cmp>0?0:cmp<0?1:((bestPlayer[0]-(g.dealer+1)+4)%4<(bestPlayer[1]-(g.dealer+1)+4)%4?0:1);
 }else winningCombo=best[0]?0:best[1]?1:-1;
 const bonuses=blot.slice();
 if(winningCombo>=0)bonuses[winningCombo]+=ordinary[winningCombo].reduce((sum,c)=>sum+(c.kind==='four'?Number(c.value)||0:Number(c.value)||0),0);
 return {bonuses,best,winningCombo};
}
function act(g,seat,action){
 if(!g||g.phase==='finished')throw Error('Раздача завершена.');
 const responseAction=action&&['contra','recontra'].includes(action.type);
 if(!responseAction&&seat!==g.turn)throw Error('Сейчас ход другого игрока.');
 if(g.phase==='bazaar'){
  if(action.type==='pass'){g.passes++;}
  else if(action.type==='bid'){
   const level=Number(action.level),boy=action.boy===true,trump=action.trump;
   if(!Number.isInteger(level)||level<8||level>40||level<=g.bid)throw Error('Заявка должна быть от 8 и выше текущей.');
   if(!boy&&!SUITS.includes(trump))throw Error('Выбери козырную масть.');
   if(!g.openingBid)g.openingBid={seat,level,trump:boy?'':trump,boy};
   g.bid=level;g.bidder=seat;g.bidTeam=team(seat);g.boy=boy;g.trump=boy?'':trump;g.passes=0;g.lastMessage=seat+' объявил '+level+' '+(boy?'Бой':trump);
  } else if(action.type==='specialRaise'){
   if(!canSpecialRaise(g,seat))throw Error('Специальное повышение сейчас недоступно: нужна 9 объявленного козыря и подходящая очередь.');
   const nextLevel=g.bid===8?9:10;
   if(nextLevel<=g.bid)throw Error('Специальное повышение должно быть выше текущей заявки.');
   g.bid=nextLevel;g.bidder=seat;g.bidTeam=team(seat);
   if(g.bid===10){g.boy=false;g.trump=g.openingBid.trump;}
   g.passes=0;g.lastMessage='Игрок '+(seat+1)+' специально повысил заявку до '+nextLevel+(g.boy?' Бой':' '+g.trump);
  } else if(action.type==='contra'){
   if(g.bidder<0||team(seat)===g.bidTeam||g.contra!==0)throw Error('Контра сейчас недоступна.');
   g.contra=1;g.lastMessage='КОНТРА';
  } else if(action.type==='recontra'){
   if(g.contra!==1||team(seat)!==g.bidTeam)throw Error('Реконтра сейчас недоступна.');
   g.contra=2;g.lastMessage='РЕКОНТРА';
  } else throw Error('Неизвестное действие базара.');
  if(g.passes>=3&&g.bidder>=0){g.phase='play';g.turn=g.bidder;g.leader=g.bidder;g.passes=0;g.lastMessage='Контракт '+g.bid+' '+(g.boy?'Бой':g.trump)+'. Начинается розыгрыш.';}
  else if(g.passes>=4&&g.bidder<0){g.phase='redeal';g.lastMessage='Все спасовали. Нужна пересдача.';}
  else if (!responseAction) g.turn=(seat+1)%4;
 } else if(g.phase==='play'&&action.type==='play'){
  const c=action.card;if(!c||!g.hands[seat].some(x=>cardKey(x)===cardKey(c)))throw Error('Этой карты нет в твоей руке.');
  const legal=legalCards(g,seat);if(!legal.some(x=>cardKey(x)===cardKey(c)))throw Error('Нельзя ходить этой картой по правилам.');
  if(!g.announcedSeats.includes(seat)){
   const combos=GameRules.findCombinations(g.hands[seat],g).map(x=>({kind:x.kind,label:x.label,suit:x.suit||'',rank:x.rank||'',top:x.top||'',value:x.value}));
   g.announcedSeats.push(seat);
   if(combos.length)g.announcements.push({seat,combos});
  }
  const i=g.hands[seat].findIndex(x=>cardKey(x)===cardKey(c));const card=g.hands[seat].splice(i,1)[0];
  g.trick.push({seat,card});g.lastMessage='Игрок '+(seat+1)+' положил '+card.r+card.s;
  if(g.trick.length===4){
   let winner=g.trick[0];for(const p of g.trick.slice(1))if(beats(p,winner,g))winner=p;
   const t=team(winner.seat),v=g.trick.reduce((n,p)=>n+cardPoints(p.card,g),0)+(g.trickNo===7?10:0);
   g.points[t]+=v;g.tricks[t]++;g.trickNo++;g.trick=[];g.turn=winner.seat;g.leader=winner.seat;g.lastMessage='Взятку забрал игрок '+(winner.seat+1)+'. Очки: '+v;
   if(g.trickNo===8){
    const raw=g.points.slice(),sai=[Math.floor(raw[0]/10),Math.floor(raw[1]/10)],tails=[raw[0]%10,raw[1]%10];
    let rem=16-sai[0]-sai[1];while(rem-->0){const k=tails[0]===tails[1]?(raw[0]>=raw[1]?0:1):(tails[0]>tails[1]?0:1);sai[k]++;tails[k]=-1;}
    const capot=g.tricks[g.bidTeam]===8,reverseCapot=g.tricks[g.bidTeam]===0;
    const made=(capot||reverseCapot)?!reverseCapot:raw[g.bidTeam]>=g.bid*10;
    const multiplier=g.boy?([2,3,5][g.contra]||2):([1,2,4][g.contra]||1);
    const base=(capot||reverseCapot)?25:16,delta=[0,0];
    const comboResult=calculateComboBonuses(g),bonuses=comboResult.bonuses;
    if(made){if(g.contra>0)delta[g.bidTeam]=g.bid*multiplier+base+bonuses[0]+bonuses[1];else{delta[g.bidTeam]=g.bid*(g.boy?2:1)+base-sai[1-g.bidTeam]+bonuses[g.bidTeam];delta[1-g.bidTeam]=sai[1-g.bidTeam]+bonuses[1-g.bidTeam];}}
    else delta[1-g.bidTeam]=g.bid*multiplier+base+bonuses[0]+bonuses[1];
    g.scores=[g.scores[0]+delta[0],g.scores[1]+delta[1]];
    g.result={raw,sai,bonuses,bestCombos:comboResult.best,winningCombo:comboResult.winningCombo,base,tricks:g.tricks.slice(),contractMade:made,delta,scores:g.scores.slice()};
    g.phase=g.scores.some(score=>score>=g.target)?'finished':'roundEnd';g.lastMessage=g.phase==='finished'?'Матч завершён! Достигнута цель '+g.target+' саи. Итог '+g.scores.join(' : ')+'.':'Раздача завершена. Саи '+sai.join(' : ')+'.';
   }
  } else g.turn=(seat+1)%4;
 } else throw Error('Действие недоступно в этой фазе.');
 g.revision++;return g;
}
module.exports={SUITS,RANKS,makeGame,publicState,act,legalCards,cardPoints,canSpecialRaise};
