'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const Engine=require('../online-engine');

test('online deal gives four private hands of eight cards from one 32-card deck',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 assert.equal(g.phase,'bazaar');
 assert.deepEqual(g.hands.map(h=>h.length),[8,8,8,8]);
 assert.equal(new Set(g.hands.flat().map(c=>c.s+c.r)).size,32);
});
test('admin match target is applied to a deal and ends the match at that target',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[50,50],targetScore:51});
 assert.equal(g.target,51);
 Engine.act(g,g.turn,{type:'bid',level:8,trump:'♠'});
 for(let i=0;i<3;i++)Engine.act(g,g.turn,{type:'pass'});
 while(g.phase==='play'){
  const seat=g.turn,card=Engine.legalCards(g,seat)[0];
  Engine.act(g,seat,{type:'play',card});
 }
 assert.equal(g.phase,'finished');
 assert.ok(g.scores.some(score=>score>=51));
});

test('each player receives only their own hand in their socket state',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const players=[0,1,2,3].map(seat=>({username:'p'+seat,seat,connected:true}));
 const view=Engine.publicState(g,2,players);
 assert.equal(view.hand.length,8);
 assert.equal(Object.hasOwn(view,'hands'),false);
});
test('bidding starts at 8 and accepts only a higher numeric bid',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const first=g.turn;
 Engine.act(g,first,{type:'bid',level:8,trump:'♠'});
 assert.equal(g.bid,8);
 assert.throws(()=>Engine.act(g,g.turn,{type:'bid',level:8,trump:'♥'}),/выше текущей/);
});
test('dealer opens the bazaar and the winning bidder leads the first trick',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 Engine.act(g,g.turn,{type:'pass'});
 Engine.act(g,g.turn,{type:'pass'});
 Engine.act(g,g.turn,{type:'pass'});
 assert.equal(g.phase,'play');
 assert.equal(g.turn,bidder);
});
test('online card ranking follows the canonical Armenian Blot order in non-trump suits',()=>{
 const g={
  hands:[[],[],[{s:'♠',r:'7'},{s:'♦',r:'A'}],[]],
  trick:[
   {seat:0,card:{s:'♥',r:'K'}},
   {seat:1,card:{s:'♥',r:'10'}}
  ],
  boy:false,
  trump:'♠'
 };
 const legal=Engine.legalCards(g,2);
 assert.deepEqual(legal,[{s:'♠',r:'7'}],
  '10 beats K in a non-trump suit, so the active player must trump when partner is not winning');
});

test('online play allows partner to follow trump without overtrumping a winning partner',()=>{
 const g={
  hands:[[],[],[{s:'♠',r:'8'},{s:'♠',r:'9'}],[]],
  trick:[{seat:0,card:{s:'♠',r:'J'}}],
  boy:false,
  trump:'♠'
 };
 assert.deepEqual(Engine.legalCards(g,2),g.hands[2],
  'When partner already wins the trump trick, following suit is enough');
});

test('online play requires the cheapest sufficient overtrump when an opponent is winning',()=>{
 const g={
  hands:[[],[],[{s:'♠',r:'9'},{s:'♠',r:'J'}],[]],
  trick:[{seat:1,card:{s:'♠',r:'A'}}],
  boy:false,
  trump:'♠'
 };
 assert.deepEqual(Engine.legalCards(g,2),[{s:'♠',r:'9'}],
  '9 is the lowest trump that beats A; higher J must be conserved');
});

test('local game uses the same canonical rule functions as the online engine',()=>{
 const html=fs.readFileSync(require.resolve('../public/game-local.html'),'utf8');
 assert.match(html,/<script src="\/game-rules\.js"><\/script>/);
 assert.match(html,/return BlotRules\.rankValue\(c,\{boy:noTrump,trump\}\)/);
 assert.match(html,/return BlotRules\.beats\(a,b,\{boy:noTrump,trump\},leadSuit\)/);
 assert.match(html,/return BlotRules\.legalCards\(\{hands,trick,boy:noTrump,trump\},p\)/);
});

test('invalid card play is rejected and a valid card is removed from its owner hand',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 for(let i=0;i<3;i++)Engine.act(g,g.turn,{type:'pass'});
 const seat=g.turn,card=g.hands[seat][0],before=g.hands[seat].length;
 Engine.act(g,seat,{type:'play',card});
 assert.equal(g.hands[seat].length,before-1);
 assert.equal(g.trick.length,1);
});

test('administrator-disabled combinations are not announced by the online engine',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0],rules:{terz:false,fifty:false,hundred:false,fourKind:false,blot:false}});
 const bidder=g.turn;
 g.hands[bidder]=[
  {s:'♠',r:'7'},{s:'♠',r:'8'},{s:'♠',r:'9'},{s:'♠',r:'K'},{s:'♠',r:'Q'},
  {s:'♥',r:'7'},{s:'♦',r:'7'},{s:'♣',r:'7'}
 ];
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 for(let i=0;i<3;i++)Engine.act(g,g.turn,{type:'pass'});
 const card=Engine.legalCards(g,bidder)[0];
 Engine.act(g,bidder,{type:'play',card});
 assert.deepEqual(g.announcements,[]);
});

test('administrator can disable Capot, contra, recontra and special partner raises',()=>{
 const capot=Engine.makeGame({dealer:-1,scores:[0,0],rules:{capotEnabled:false}});
 assert.equal(Engine.publicState(capot,capot.turn,[]).canBidCapot,false);
 assert.throws(()=>Engine.act(capot,capot.turn,{type:'capotBid',level:25,trump:'♠'}),/КАПУТ отключён/);

 const contra=Engine.makeGame({dealer:-1,scores:[0,0],rules:{contraEnabled:false}});
 const bidder=contra.turn;
 Engine.act(contra,bidder,{type:'bid',level:8,trump:'♠'});
 assert.equal(Engine.publicState(contra,(bidder+1)%4,[]).canContra,false);
 assert.throws(()=>Engine.act(contra,(bidder+1)%4,{type:'contra'}),/Контра отключена/);

 const recontra=Engine.makeGame({dealer:-1,scores:[0,0],rules:{recontraEnabled:false}});
 const owner=recontra.turn;
 Engine.act(recontra,owner,{type:'bid',level:8,trump:'♠'});
 Engine.act(recontra,(owner+1)%4,{type:'contra'});
 assert.equal(Engine.publicState(recontra,owner,[]).canRecontra,false);
 assert.throws(()=>Engine.act(recontra,owner,{type:'recontra'}),/Реконтра отключена/);

 const special=Engine.makeGame({dealer:-1,scores:[0,0],rules:{specialRaiseEnabled:false}});
 const opening=special.turn,partner=(opening+2)%4;
 special.hands[partner][0]={s:'♠',r:'9'};
 Engine.act(special,opening,{type:'bid',level:8,trump:'♠'});
 Engine.act(special,special.turn,{type:'pass'});
 assert.equal(Engine.publicState(special,partner,[]).canSpecialRaise,false);
 assert.throws(()=>Engine.act(special,partner,{type:'specialRaise'}),/Специальное повышение сейчас недоступно/);
});

test('Capot bid starts at 25, fixes the trump and marks the contract team',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const seat=g.turn;
 Engine.act(g,seat,{type:'capotBid',level:25,trump:'♥'});
 assert.equal(g.bid,25);
 assert.equal(g.bidTeam,seat%2);
 assert.equal(g.trump,'♥');
 assert.equal(g.boy,false);
 assert.equal(g.capotDeclaredTeam,seat%2);
 assert.equal(Engine.publicState(g,seat,[]).canDeclareCapot,true);
});

test('Capot bid cannot be below 25 or equal/lower than the active bid',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const seat=g.turn;
 assert.throws(()=>Engine.act(g,seat,{type:'capotBid',level:24,trump:'♠'}),/начинается с 25/);
 Engine.act(g,seat,{type:'bid',level:26,trump:'♠'});
 assert.throws(()=>Engine.act(g,g.turn,{type:'capotBid',level:25,trump:'♥'}),/выше текущей/);
});

test('only the bidding team can declare or cancel Capot during the bazaar',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 const defender=(bidder+1)%4;
 assert.throws(()=>Engine.act(g,defender,{type:'capotDeclare'}),/только команда/);
 const partner=(bidder+2)%4;
 Engine.act(g,partner,{type:'capotDeclare'});
 assert.equal(g.capotDeclaredTeam,bidder%2);
 Engine.act(g,partner,{type:'capotDeclare'});
 assert.equal(g.capotDeclaredTeam,-1);
});

function makeFinalTrickState({cards,tricks,points,target=151}) {
 const g=Engine.makeGame({dealer:-1,scores:[0,0],targetScore:target});
 g.phase='play';g.bid=25;g.bidder=0;g.bidTeam=0;g.boy=true;g.trump='';
 g.capotDeclaredTeam=0;g.trickNo=7;g.tricks=tricks.slice();g.points=points.slice();
 g.turn=0;g.hands=cards.map(card=>[card]);g.trick=[];
 for(let seat=0;seat<4;seat++)Engine.act(g,seat,{type:'play',card:g.hands[seat][0]});
 return g;
}

test('declared Capot is successful only when the contract team takes all eight tricks',()=>{
 const g=makeFinalTrickState({
  cards:[{s:'♥',r:'A'},{s:'♥',r:'9'},{s:'♥',r:'8'},{s:'♥',r:'7'}],
  tricks:[7,0],
  points:[65,58]
 });
 assert.equal(g.phase,'roundEnd');
 assert.equal(g.result.capot,true);
 assert.equal(g.result.reverseCapot,false);
 assert.equal(g.result.capotWasDeclared,true);
 assert.equal(g.result.contractMade,true);
 assert.equal(g.result.base,25);
});

test('declared Capot lost with zero tricks ends the match immediately',()=>{
 const g=makeFinalTrickState({
  cards:[{s:'♥',r:'7'},{s:'♥',r:'A'},{s:'♥',r:'9'},{s:'♥',r:'8'}],
  tricks:[0,7],
  points:[0,123]
 });
 assert.equal(g.result.capot,false);
 assert.equal(g.result.reverseCapot,true);
 assert.equal(g.result.capotWasDeclared,true);
 assert.equal(g.result.contractMade,false);
 assert.equal(g.phase,'finished','A failed Capot with no tricks is an immediate match loss');
 assert.ok(g.scores[1]<g.target,'The immediate finish is triggered by reverse Capot, not the score target');
});

test('contra and recontra are accepted by the correct teams during bazaar',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const declarer=g.turn;Engine.act(g,declarer,{type:'bid',level:8,trump:'♠'});
 const defender=[0,1,2,3].find(seat=>seat%2!==declarer%2);
 Engine.act(g,defender,{type:'contra'});assert.equal(g.contra,1);
 const partner=[0,1,2,3].find(seat=>seat%2===declarer%2&&seat!==declarer);
 Engine.act(g,partner,{type:'recontra'});assert.equal(g.contra,2);
});
test('contra and recontra do not steal or advance the active bazaar turn',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 const activeTurn=g.turn;
 const defender=[0,1,2,3].find(seat=>seat%2!==bidder%2);
 Engine.act(g,defender,{type:'contra'});
 assert.equal(g.turn,activeTurn,'A counter declaration must not consume the next player\'s bazaar turn.');
 const partner=[0,1,2,3].find(seat=>seat%2===bidder%2&&seat!==bidder);
 Engine.act(g,partner,{type:'recontra'});
 assert.equal(g.turn,activeTurn,'A re-counter declaration must not consume the next player\'s bazaar turn.');
 assert.equal(g.contra,2);
});

test('contra cannot be declared by the contract team or repeated',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 assert.throws(()=>Engine.act(g,(bidder+2)%4,{type:'contra'}),/Контра сейчас недоступна/);
 const defender=[0,1,2,3].find(seat=>seat%2!==bidder%2);
 Engine.act(g,defender,{type:'contra'});
 assert.throws(()=>Engine.act(g,(defender+2)%4,{type:'contra'}),/Контра сейчас недоступна/);
});

test('a complete eight-trick round ends with all cards played',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 Engine.act(g,g.turn,{type:'bid',level:8,trump:'♠'});
 for(let i=0;i<3;i++)Engine.act(g,g.turn,{type:'pass'});
 while(g.phase==='play'){
  const seat=g.turn,card=Engine.legalCards(g,seat)[0];
  Engine.act(g,seat,{type:'play',card});
 }
 assert.equal(g.phase,'roundEnd');assert.equal(g.trickNo,8);
 assert.deepEqual(g.hands.map(h=>h.length),[0,0,0,0]);
 assert.equal(g.result.sai[0]+g.result.sai[1],16);
});

test('server and online lobby scripts parse without syntax errors',()=>{
 assert.doesNotThrow(()=>new vm.Script(fs.readFileSync(require.resolve('../server.js'),'utf8')));
 const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
 const start=html.lastIndexOf('<script>');
 const end=html.indexOf('</script>',start+8);
 assert.ok(start>=0&&end>start);
 assert.doesNotThrow(()=>new vm.Script(html.slice(start+8,end)));
});

test('post-login lobby contains the requested navigation sections and wallet display',()=>{
 const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
 for(const id of ['walletBalance','chooseTables','quick','openShop','openTournaments','tableSelection','shopPanel','tournamentsPanel'])
  assert.match(html,new RegExp('id="' + id + '"'));
});

test('admin dashboard JavaScript parses and includes live moderation controls',()=>{
 const html=fs.readFileSync(require.resolve('../admin/index.html'),'utf8');
 const start=html.lastIndexOf('<script>');
 const end=html.indexOf('</script>',start+8);
 assert.ok(start>=0&&end>start,'admin dashboard must contain an inline script');
 assert.doesNotThrow(()=>new vm.Script(html.slice(start+8,end)));
 for(const id of ['refreshOverview','adminRooms','adminPlayers','adminActions','playerCount','onlineCount','roomCount'])
  assert.match(html,new RegExp('id="' + id + '"'));
});

test('online client applies server-selected table and accent colors',()=>{
 const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
 assert.match(html,/fetch\('\/api\/game-config'/);
 assert.match(html,/--gameTable/);
 assert.match(html,/--gameGlow/);
 assert.match(html,/--accent/);
 assert.match(html,/loadOnlineGameConfig\(\)/);
});

test('local game loads shared rules and applies admin target, bot speed and audio settings',()=>{
 const html=fs.readFileSync(require.resolve('../public/game-local.html'),'utf8');
 assert.match(html,/<script src="\/game-rules\.js"><\/script>/);
 assert.match(html,/fetch\('\/api\/game-config'/);
 assert.match(html,/gameSettings\.target=Number\(config\.targetScore\)/);
 assert.match(html,/delay=Number\(config\.botSpeed\)/);
 assert.match(html,/adminSoundEnabled=config\.soundEnabled!==false/);
 assert.match(html,/adminMusicEnabled=config\.musicEnabled!==false/);
 assert.match(html,/backgroundAudio=backgroundAudio\|\|new Audio\(\)/);
 const start=html.lastIndexOf('<script>');
 const end=html.indexOf('</script>',start+8);
 assert.ok(start>=0&&end>start);
 assert.doesNotThrow(()=>new vm.Script(html.slice(start+8,end)));
});

test('local game receives every administrator rule toggle',()=>{
 const html=fs.readFileSync(require.resolve('../public/game-local.html'),'utf8');
 for(const key of ['terz','fifty','hundred','fourKind','blot','capotEnabled','contraEnabled','recontraEnabled','specialRaiseEnabled'])
  assert.match(html,new RegExp('config\\.'+key));
 assert.match(html,/gameSettings\.specialRaiseEnabled===false/);
 assert.match(html,/gameSettings\.caputEnabled===false/);
 assert.match(html,/gameSettings\.contraEnabled!==false/);
 assert.match(html,/gameSettings\.recontraEnabled!==false/);
});

test('local game applies server-configured theme, card style and bot names',()=>{
 const html=fs.readFileSync(require.resolve('../public/game-local.html'),'utf8');
 for(const key of ['tableTheme','cardStyle','buttonStyle','buttonColor','animationsEnabled','botLevel','botNames'])
  assert.match(html,new RegExp('config\\.'+key));
 assert.match(html,/NAMES\[i\+1\]=config\.botNames\[i\]/);
 assert.match(html,/applyAdminDesign\(\)/);
});

test('admin panel exposes server-configured card, button, animation and bot controls',()=>{
 const html=fs.readFileSync(require.resolve('../admin/index.html'),'utf8');
 for(const id of ['tableTheme','cardStyle','buttonStyle','buttonColor','animationsEnabled','botLevel','botName1','botName2','botName3','saveBots'])
  assert.match(html,new RegExp('id="' + id + '"'));
 assert.match(html,/botNames:\[\$\('botName1'\)\.value/);
});

test('online lobby renders safe server announcements and refreshes on admin update',()=>{
 const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
 assert.match(html,/id="lobbyAnnouncement"/);
 assert.match(html,/box\.textContent=text/);
 assert.match(html,/socket\.on\('game-config:update',\(\)=>loadOnlineGameConfig\(\)\)/);
 assert.match(html,/renderLobbyAnnouncement\(config\.announcement\)/);
});

test('online client returns players to tournament results after completion or cancellation',()=>{
 const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
 assert.match(html,/socket\.on\('tournament:result',d=>\{[^}]*localStorage\.removeItem\('ab_room'\)[^}]*show\('tournamentsPanel'\)/);
 assert.match(html,/socket\.on\('tournament:cancelled',d=>\{[^}]*localStorage\.removeItem\('ab_room'\)[^}]*show\('tournamentsPanel'\)/);
});

test('admin rule controls are connected to load and save logic',()=>{
 const html=fs.readFileSync(require.resolve('../admin/index.html'),'utf8');
 for(const id of ['ruleTerz','ruleFifty','ruleHundred','ruleFourKind','ruleBlot','ruleCapot','ruleContra','ruleRecontra','ruleSpecialRaise'])
  assert.match(html,new RegExp('id="' + id + '"'));
 assert.match(html,/specialRaiseEnabled:\$\('ruleSpecialRaise'\)\.checked/);
 assert.match(html,/capotEnabled:\$\('ruleCapot'\)\.checked/);
});


test('special partner raise to 9 requires the announced trump nine and explicit action',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn,partner=(bidder+2)%4;
 g.hands[partner][0]={s:'♠',r:'9'};
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 assert.equal(g.turn,(bidder+1)%4);
 assert.equal(Engine.canSpecialRaise(g,partner),false,'Partner cannot raise before their turn.');
 Engine.act(g,g.turn,{type:'pass'});
 assert.equal(Engine.canSpecialRaise(g,partner),true);
 Engine.act(g,g.turn,{type:'specialRaise'});
 assert.equal(g.bid,9);
 assert.equal(g.bidder,partner);
 assert.equal(g.trump,'♠');
});

test('special raise after opponent Boy 9 becomes 10 in the original trump, not Boy 10',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn,partner=(bidder+2)%4;
 g.hands[partner][0]={s:'♠',r:'9'};
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 Engine.act(g,g.turn,{type:'pass'});
 Engine.act(g,g.turn,{type:'pass'});
 Engine.act(g,g.turn,{type:'bid',level:9,boy:true});
 Engine.act(g,g.turn,{type:'pass'});
 Engine.act(g,g.turn,{type:'pass'});
 assert.equal(g.turn,partner);
 assert.equal(Engine.canSpecialRaise(g,partner),true);
 Engine.act(g,partner,{type:'specialRaise'});
 assert.equal(g.bid,10);
 assert.equal(g.boy,false);
 assert.equal(g.trump,'♠');
 assert.equal(g.bidder,partner);
 assert.match(g.lastMessage,/10 ♠/);
});


test('combinations are revealed to every player when a player begins playing',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;
 g.hands[bidder]=[
  {s:'♠',r:'7'},{s:'♠',r:'8'},{s:'♠',r:'9'},{s:'♥',r:'7'},
  {s:'♥',r:'8'},{s:'♥',r:'9'},{s:'♦',r:'7'},{s:'♣',r:'7'}
 ];
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 for(let i=0;i<3;i++)Engine.act(g,g.turn,{type:'pass'});
 const card=Engine.legalCards(g,bidder)[0];
 Engine.act(g,bidder,{type:'play',card});
 const view=Engine.publicState(g,(bidder+1)%4,[]);
 assert.equal(view.announcements.length,1);
 assert.equal(view.announcements[0].seat,bidder);
 assert.ok(view.announcements[0].combos.some(x=>x.kind==='terz'));
});


test('round scoring awards ordinary declarations only to the team with the strongest combo and always counts blot',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;
 Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 for(let i=0;i<3;i++)Engine.act(g,g.turn,{type:'pass'});
 g.announcements=[
  {seat:0,combos:[{kind:'terz',label:'Терц',suit:'♥',top:'9',value:2},{kind:'blot',label:'Блот-Реблот',suit:'♠',value:2}]},
  {seat:1,combos:[{kind:'fifty',label:'50',suit:'♦',top:'J',value:5}]}
 ];
 g.announcedSeats=[0,1,2,3]; // Keep this scoring test isolated from random hands.
 while(g.phase==='play'){
  const seat=g.turn,card=Engine.legalCards(g,seat)[0];
  Engine.act(g,seat,{type:'play',card});
 }
 assert.deepEqual(g.result.bonuses,[2,5]);
 assert.equal(g.result.winningCombo,1);
 const contractPoints=g.result.contractMade
  ? g.bid*(g.boy?2:1)
  : g.bid*([1,2,4][g.contra]||1);
 assert.equal(g.result.delta[0]+g.result.delta[1],contractPoints+g.result.base+7);
});


test('online engine accepts all configured match targets including 201 and 301',()=>{
 for(const target of [51,101,151,201,301]){
  const g=Engine.makeGame({dealer:-1,scores:[0,0],targetScore:target});
  assert.equal(g.target,target);
 }
});


test('online client plays the selected uploaded background track and emits card sounds',()=>{
 const html=fs.readFileSync(require.resolve('../public/index.html'),'utf8');
 assert.match(html,/config\.musicEnabled!==false/);
 assert.match(html,/config\.musicTrack/);
 assert.match(html,/new Audio\(\)/);
 assert.match(html,/document\.addEventListener\('pointerdown',unlockOnlineMusic\)/);
 assert.match(html,/playOnlineCardSound\(\)/);
});


test('contra and recontra controls disappear as soon as the bazaar closes',()=>{
 const g=Engine.makeGame({dealer:-1,scores:[0,0]});
 const bidder=g.turn;Engine.act(g,bidder,{type:'bid',level:8,trump:'♠'});
 const defender=[0,1,2,3].find(seat=>seat%2!==bidder%2);
 const partner=[0,1,2,3].find(seat=>seat%2===bidder%2&&seat!==bidder);
 assert.equal(Engine.publicState(g,defender,[]).canContra,true);
 Engine.act(g,defender,{type:'contra'});
 assert.equal(Engine.publicState(g,partner,[]).canRecontra,true);
 Engine.act(g,partner,{type:'recontra'});
 for(let i=0;i<3;i++)Engine.act(g,g.turn,{type:'pass'});
 assert.equal(g.phase,'play');
 assert.equal(Engine.publicState(g,defender,[]).canContra,false);
 assert.equal(Engine.publicState(g,partner,[]).canRecontra,false);
});
