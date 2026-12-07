'use strict';
const GameRules = require('./game-rules');
const SUITS = ['♠','♥','♦','♣'];
const RANKS = ['7','8','9','10','J','Q','K','A'];
const team = seat => seat % 2;
const shuffle = a => { for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];} return a; };
function makeDeck(){return shuffle(SUITS.flatMap(s=>RANKS.map(r=>({s,r}))));}
function cardKey(c){return c.s+c.r;}
function rankValue(c,g){return GameRules.rankValue(c,g);}
function cardPoints(c,g){return GameRules.cardPoints(c,g);}
function beats(a,b,g){
 const lead=g.trick[0].card.s;
 return GameRules.beats({p:a.seat,c:a.card},{p:b.seat,c:b.card},g,lead);
}
function legalCards(g,seat){
 const rulesGame={hands:g.hands,trick:g.trick.map(play=>({p:play.seat,c:play.card})),boy:g.boy,trump:g.trump};
 return GameRules.legalCards(rulesGame,seat);
}
function makeGame(room){
 const dealer=room.dealer??-1, nextDealer=(dealer+1)%4, deck=makeDeck(),hands=[[],[],[],[]];
 for(let i=0;i<8;i++)for(let p=0;p<4;p++)hands[p].push(deck.pop());
 for(const h of hands)h.sort((a,b)=>SUITS.indexOf(a.s)-SUITS.indexOf(b.s)||RANKS.indexOf(a.r)-RANKS.indexOf(b.r));
 const inputRules=room.rules||{};
 const rules={
  terz:inputRules.terz!==false,
  fifty:inputRules.fifty!==false,
  hundred:inputRules.hundred!==false,
  fourKind:inputRules.fourKind!==false,
  blot:inputRules.blot!==false,
  capotEnabled:inputRules.capotEnabled!==false,
  contraEnabled:inputRules.contraEnabled!==false,
  recontraEnabled:inputRules.recontraEnabled!==false,
  specialRaiseEnabled:inputRules.specialRaiseEnabled!==false
 };
 return {phase:'bazaar',dealer:nextDealer,hands,turn:nextDealer,bid:0,bidder:-1,bidTeam:-1,trump:'♠',boy:false,openingBid:null,capotDeclaredTeam:-1,rules,passes:0,contra:0,trick:[],lastTrick:[],trickNo:0,leader:nextDealer,announcements:[],announcedSeats:[],points:[0,0],tricks:[0,0],scores:room.scores||[0,0],target:[51,101,151,201,301].includes(Number(room.targetScore))?Number(room.targetScore):101,lastMessage:'Карты розданы. Базар начинается с 8.',revision:1};
}
function comboEnabled(combo,rules){
 if(!rules)return true;
 if(combo.kind==='terz')return rules.terz!==false;
 if(combo.kind==='fifty')return rules.fifty!==false;
 if(combo.kind==='hundred')return rules.hundred!==false;
 if(combo.kind==='four')return rules.fourKind!==false;
 if(combo.kind==='blot')return rules.blot!==false;
 return true;
}
function canSpecialRaise(g,seat){
 if(g.rules?.specialRaiseEnabled===false||g.phase!=='bazaar'||seat!==g.turn||!g.openingBid||!g.openingBid.trump)return false;
 const holdsNine=g.hands[seat].some(c=>c.s===g.openingBid.trump&&c.r==='9');
 if(!holdsNine)return false;
 const partnerTeam=g.openingBid.seat%2;
 if(seat%2!==partnerTeam)return false;
 if(g.bid===8&&!g.boy&&g.bidder===g.openingBid.seat)return seat!==g.openingBid.seat;
 return g.bid===9&&g.boy&&g.bidder%2!==partnerTeam;
}
function publicState(g,seat,players){
 const legalCardKeys=g.phase==='play'&&g.turn===seat?legalCards(g,seat).map(cardKey):[];
 return {legalCardKeys,announcements:g.announcements||[],rules:g.rules||{},canSpecialRaise:canSpecialRaise(g,seat),canBidCapot:g.rules?.capotEnabled!==false&&g.phase==='bazaar'&&g.turn===seat,canDeclareCapot:g.rules?.capotEnabled!==false&&(g.phase==='bazaar'||(g.phase==='play'&&g.trickNo===0))&&g.bidTeam>=0&&team(seat)===g.bidTeam,canContra:g.phase==='bazaar'&&g.rules?.contraEnabled!==false&&g.bidder>=0&&team(seat)!==g.bidTeam&&g.contra===0,canRecontra:g.phase==='bazaar'&&g.rules?.recontraEnabled!==false&&g.contra===1&&team(seat)===g.bidTeam,capotDeclaredTeam:Number.isInteger(g.capotDeclaredTeam)?g.capotDeclaredTeam:-1,phase:g.phase,dealer:g.dealer,turn:g.turn,bid:g.bid,bidder:g.bidder,bidTeam:g.bidTeam,trump:g.trump,boy:g.boy,passes:g.passes,contra:g.contra,trick:(g.trick.length?g.trick:(g.lastTrick||[])).map(x=>({seat:x.seat,card:x.card})),trickComplete:!g.trick.length&&(g.lastTrick||[]).length===4,trickNo:g.trickNo,leader:g.leader,points:g.points,tricks:g.tricks,scores:g.scores,target:g.target,lastMessage:g.lastMessage,revision:g.revision,hand:g.hands[seat],counts:g.hands.map(h=>h.length),players};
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
 const responseAction=action&&['contra','recontra','capotDeclare'].includes(action.type);
 if(!responseAction&&seat!==g.turn)throw Error('Сейчас ход другого игрока.');
 if(g.phase==='bazaar'){
  if(action.type==='capotDeclare'){
   if(g.rules?.capotEnabled===false)throw Error('КАПУТ отключён главным администратором.');
   if(g.bidTeam<0||team(seat)!==g.bidTeam)throw Error('КАПУТ может объявить только команда, выигравшая базар.');
   g.capotDeclaredTeam=g.capotDeclaredTeam===g.bidTeam?-1:g.bidTeam;
   g.lastMessage=g.capotDeclaredTeam===g.bidTeam?'КАПУТ объявлен: команда обязуется взять все 8 взяток.':'Объявление КАПУТ снято.';
  } else if(action.type==='pass'){g.passes++;}
  else if(action.type==='bid'){
   const level=Number(action.level),boy=action.boy===true,trump=action.trump;
   if(!Number.isInteger(level)||level<8||level>40||level<=g.bid)throw Error('Заявка должна быть от 8 и выше текущей.');
   if(g.capotDeclaredTeam>=0&&level<25)throw Error('После объявления КАПУТ можно заявлять только 25 или выше.');
   if(!boy&&!SUITS.includes(trump))throw Error('Выбери козырную масть.');
   if(!g.openingBid)g.openingBid={seat,level,trump:boy?'':trump,boy};
   g.bid=level;g.bidder=seat;g.bidTeam=team(seat);g.boy=boy;g.trump=boy?'':trump;g.passes=0;g.lastMessage=seat+' объявил '+level+' '+(boy?'Бой':trump);
  } else if(action.type==='capotBid'){
   if(g.rules?.capotEnabled===false)throw Error('КАПУТ отключён главным администратором.');
   const level=Number(action.level),suit=action.trump;
   if(!Number.isInteger(level)||level<25||level>40||level<=g.bid)throw Error('КАПУТ начинается с 25 и должен быть выше текущей заявки.');
   if(!SUITS.includes(suit))throw Error('Для КАПУТ выбери козырную масть.');
   g.bid=level;g.bidder=seat;g.bidTeam=team(seat);g.boy=false;g.trump=suit;g.capotDeclaredTeam=g.bidTeam;g.passes=0;
   g.lastMessage='Игрок '+(seat+1)+' объявил КАПУТ '+level+' '+suit+': команда обязуется взять все 8 взяток.';
  } else if(action.type==='specialRaise'){
   if(!canSpecialRaise(g,seat))throw Error('Специальное повышение сейчас недоступно: нужна 9 объявленного козыря и подходящая очередь.');
   const nextLevel=g.bid===8?9:10;
   if(nextLevel<=g.bid)throw Error('Специальное повышение должно быть выше текущей заявки.');
   g.bid=nextLevel;g.bidder=seat;g.bidTeam=team(seat);
   if(g.bid===10){g.boy=false;g.trump=g.openingBid.trump;}
   g.passes=0;g.lastMessage='Игрок '+(seat+1)+' специально повысил заявку до '+nextLevel+(g.boy?' Бой':' '+g.trump);
  } else if(action.type==='contra'){
   if(g.rules?.contraEnabled===false)throw Error('Контра отключена главным администратором.');
   if(g.bidder<0||team(seat)===g.bidTeam||g.contra!==0)throw Error('Контра сейчас недоступна.');
   g.contra=1;g.lastMessage='КОНТРА';
  } else if(action.type==='recontra'){
   if(g.rules?.recontraEnabled===false)throw Error('Реконтра отключена главным администратором.');
   if(g.contra!==1||team(seat)!==g.bidTeam)throw Error('Реконтра сейчас недоступна.');
   g.contra=2;g.lastMessage='РЕКОНТРА';
  } else throw Error('Неизвестное действие базара.');
  if(g.passes>=3&&g.bidder>=0){g.phase='play';g.turn=g.bidder;g.leader=g.bidder;g.passes=0;g.lastMessage='Контракт '+g.bid+' '+(g.boy?'Бой':g.trump)+'. Начинается розыгрыш.';}
  else if(g.passes>=4&&g.bidder<0){g.phase='redeal';g.lastMessage='Все спасовали. Нужна пересдача.';}
  else if (!responseAction) g.turn=(seat+1)%4;
 } else if(g.phase==='play'&&action.type==='capotDeclare'){
  if(g.rules?.capotEnabled===false)throw Error('КАПУТ отключён главным администратором.');
  if(g.trickNo!==0||g.bidTeam<0||team(seat)!==g.bidTeam)throw Error('КАПУТ можно объявить только своей команде до завершения первой взятки.');
  g.capotDeclaredTeam=g.capotDeclaredTeam===g.bidTeam?-1:g.bidTeam;
  g.lastMessage=g.capotDeclaredTeam===g.bidTeam?'КАПУТ объявлен: команда обязуется взять все 8 взяток.':'Объявление КАПУТ снято.';
 } else if(g.phase==='play'&&action.type==='play'){
  const c=action.card;if(!c||!g.hands[seat].some(x=>cardKey(x)===cardKey(c)))throw Error('Этой карты нет в твоей руке.');
  const legal=legalCards(g,seat);if(!legal.some(x=>cardKey(x)===cardKey(c)))throw Error('Нельзя ходить этой картой по правилам.');
  if(!g.announcedSeats.includes(seat)){
   const combos=GameRules.findCombinations(g.hands[seat],g).filter(x=>comboEnabled(x,g.rules)).map(x=>({kind:x.kind,label:x.label,suit:x.suit||'',rank:x.rank||'',top:x.top||'',value:x.value}));
   g.announcedSeats.push(seat);
   if(combos.length)g.announcements.push({seat,combos});
  }
  const i=g.hands[seat].findIndex(x=>cardKey(x)===cardKey(c));const card=g.hands[seat].splice(i,1)[0];
  g.lastTrick=[];g.trick.push({seat,card});g.lastMessage='Игрок '+(seat+1)+' положил '+card.r+card.s;
  if(g.trick.length===4){
   let winner=g.trick[0];for(const p of g.trick.slice(1))if(beats(p,winner,g))winner=p;
   const t=team(winner.seat),v=g.trick.reduce((n,p)=>n+cardPoints(p.card,g),0)+(g.trickNo===7?10:0);
   g.points[t]+=v;g.tricks[t]++;g.trickNo++;g.lastTrick=g.trick.slice();g.trick=[];g.turn=winner.seat;g.leader=winner.seat;g.lastMessage='Взятку забрал игрок '+(winner.seat+1)+'. Очки: '+v;
   if(g.trickNo===8){
    const raw=g.points.slice(),sai=[Math.floor(raw[0]/10),Math.floor(raw[1]/10)],tails=[raw[0]%10,raw[1]%10];
    let rem=16-sai[0]-sai[1];while(rem-->0){const k=tails[0]===tails[1]?(raw[0]>=raw[1]?0:1):(tails[0]>tails[1]?0:1);sai[k]++;tails[k]=-1;}
    const capot=g.tricks[g.bidTeam]===8,reverseCapot=g.tricks[g.bidTeam]===0;
    const capotWasDeclared=g.capotDeclaredTeam===g.bidTeam;
    const made=capotWasDeclared?capot:raw[g.bidTeam]>=g.bid*10;
    const multiplier=g.boy?([2,3,5][g.contra]||2):([1,2,4][g.contra]||1);
    const base=(capot||reverseCapot||capotWasDeclared)?25:16,delta=[0,0];
    const comboResult=calculateComboBonuses(g),bonuses=comboResult.bonuses;
    if(made){if(g.contra>0)delta[g.bidTeam]=g.bid*multiplier+base+bonuses[0]+bonuses[1];else{delta[g.bidTeam]=g.bid*(g.boy?2:1)+base-sai[1-g.bidTeam]+bonuses[g.bidTeam];delta[1-g.bidTeam]=sai[1-g.bidTeam]+bonuses[1-g.bidTeam];}}
    else delta[1-g.bidTeam]=g.bid*multiplier+base+bonuses[0]+bonuses[1];
    g.scores=[g.scores[0]+delta[0],g.scores[1]+delta[1]];
    g.result={raw,sai,bonuses,bestCombos:comboResult.best,winningCombo:comboResult.winningCombo,base,tricks:g.tricks.slice(),contractMade:made,capot,reverseCapot,capotWasDeclared,delta,scores:g.scores.slice()};
    g.phase=(reverseCapot&&capotWasDeclared)||g.scores.some(score=>score>=g.target)?'finished':'roundEnd';g.lastMessage=g.phase==='finished'?'Матч завершён! Достигнута цель '+g.target+' саи. Итог '+g.scores.join(' : ')+'.':'Раздача завершена. Саи '+sai.join(' : ')+'.';
   }
  } else g.turn=(seat+1)%4;
 } else throw Error('Действие недоступно в этой фазе.');
 g.revision++;return g;
}
module.exports={SUITS,RANKS,makeGame,publicState,act,legalCards,cardPoints,canSpecialRaise};
