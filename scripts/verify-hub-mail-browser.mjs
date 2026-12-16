// Runs inside the normal-build browser suite, on its existing synthetic
// loopback origin. No requests reach an Agent Manager service.
export async function verifyHubMail(server,cdp,waitFor,assert){
  const edgeA="a::b",edgeB="a::c";
  const hold=(id,edgeKey,text,toAgentId)=>({
    id,edgeKey,text,toAgentId,status:"held",workstreamId:"mail",exchangeId:"chain",pausedRevision:4,
    fromIdeaId:"a",fromIdeaName:"Sender",fromAgentId:"from",toIdeaId:edgeKey.at(-1),
    toIdeaName:"Receiver",wake:true,createdAt:Date.now(),relationship:"child"
  });
  const holds=[hold("first",edgeA,"First hold","machine:laptop:codex-app:first"),
    hold("second",edgeA,"Second hold","machine:laptop:codex-app:second"),
    hold("legacy",edgeB,"Legacy hold","local-id")];
  const edges=[edgeA,edgeB].map(edgeKey=>({edgeKey,ideaAName:"Sender",ideaBName:edgeKey.at(-1),
    currentLinkStatus:"canonical",heldCount:holds.filter(h=>h.edgeKey===edgeKey).length}));
  const posts=[],focus=[];
  server.showHub({
    hubMailWorkstreams:[{id:"mail",name:"Mounted"}],peerEdgeCounts:{mail:{unread:3,held:3}},
    peerHeldExchanges:holds.map(({text,...row})=>row)
  },(req,res,url)=>{
    const path=decodeURIComponent(url.pathname);
    if(!path.includes("peer-"))return false;
    const reply=data=>{res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(data))};
    if(path.endsWith("/peer-edges"))reply({edges,totalExchanges:3});
    else if(path.endsWith("/activity")){
      const edgeKey=path.split("/").at(-2);
      focus.push(url.searchParams.get("held"));
      reply({edgeKey,endpoints:{aId:"a",bId:edgeKey.at(-1)},currentLinkStatus:"canonical",
        exchanges:holds.filter(h=>h.edgeKey===edgeKey)});
    }else{
      let raw="";
      req.on("data",chunk=>raw+=chunk);
      req.on("end",()=>{posts.push({path,method:req.method,body:JSON.parse(raw)});reply({})});
    }
    return true;
  });
  const run=code=>cdp.evalJs(`(()=>{const root=document.querySelector(".hub-mail");const find=s=>root?.querySelector(s);const send=()=>find(".edge-continue-btn");${code}})()`);
  await waitFor(()=>run('return !!find("button")'),"Mounted hub messages");
  await run('find("button").click()');
  await waitFor(()=>run('return find(".edge-exchange-text")?.textContent==="First hold"'),"Oldest hold");
  await run(`const select=find(".hub-mail-filters label:last-child select");select.value="second";select.dispatchEvent(new Event("change",{bubbles:true}))`);
  await waitFor(()=>run('return find(".edge-exchange-text")?.textContent==="Second hold"'),"Selected hold first");
  assert(focus.at(-1)==="second" && await run('return find(".edge-held-dest").textContent.includes("laptop · codex-app · second")'),"Wrong focus or destination");
  await run('window.confirm=msg=>{window.question=msg;return false};send().click()');
  assert(await run('return window.question.includes("machine:laptop:codex-app:second")') && !posts.length,"Cancel must leave the hold alone");
  await run('window.confirm=()=>true;send().click()');
  await waitFor(()=>posts.length===1,"Confirmed one held message");
  const post=posts[0];
  assert(post.path==="/api/peer-exchanges/second/continue" && post.method==="POST" &&
    post.body.exchangeId==="chain" && post.body.expectedPausedRevision===4,"Wrong approval target");
  await run('find(".edge-activity-tab:last-child").click()');
  await waitFor(()=>run('return find(".edge-exchange-text")?.textContent==="Legacy hold"'),"Switch hub edge");
  assert(await run('return send().disabled && find(".edge-held-note").textContent.includes("before migration")') &&
    posts.length===1,"Imported hold must stay disabled");
  console.log("PASS hub mail focus, destination, cancellation, exact approval, edge switching and legacy hold");
}
