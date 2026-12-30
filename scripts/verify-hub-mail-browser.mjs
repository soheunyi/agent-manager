// Runs inside the normal-build browser suite, on its existing synthetic
// loopback origin. No requests reach an Agent Manager service.
export async function verifyHubMail(server,cdp,waitFor,assert){
  const edgeA="a::b",edgeB="a::c";
  const start=Date.now()-60_000;
  const hold=(id,edgeKey,text,toAgentId,n)=>({
    id,edgeKey,text,toAgentId,status:"held",workstreamId:"mail",exchangeId:"chain",pausedRevision:4,
    fromIdeaId:"a",fromIdeaName:"Sender",fromAgentId:"from",toIdeaId:edgeKey.at(-1),
    toIdeaName:"Receiver",wake:true,createdAt:start+n*1000,relationship:"child"
  });
  const holds=[hold("first",edgeA,"First hold","machine:laptop:codex-app:first",0),
    hold("second",edgeA,"Second hold","machine:laptop:codex-app:second",1),
    hold("legacy",edgeB,"Legacy hold","local-id",2)];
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
  const run=code=>cdp.evalJs(`(()=>{const root=document.querySelector(".ov-sheet");const find=s=>root?.querySelector(s);const send=()=>find(".edge-continue-btn");${code}})()`);
  await waitFor(()=>cdp.evalJs(`document.querySelector(".ov-stream.is-open")?.textContent.includes("Mounted") ?? false`),"Mounted hub messages");
  await cdp.evalJs(`__ui.click(".ov-talk button","More")`);
  assert(await cdp.evalJs(`__ui.all("[role=menuitem]","Messages between agents")[0].textContent.includes("3 unread")`),"The menu does not say how many messages are unread");
  await cdp.evalJs(`__ui.click("[role=menuitem]","Messages between agents")`);
  await waitFor(()=>run('return find(".edge-exchange-text")?.textContent==="First hold"'),"Oldest hold");
  await cdp.evalJs("__ui.escape()");
  await waitFor(()=>cdp.evalJs('!document.querySelector(".ov-sheet")'),"Closed the whole history");
  // The dock leads to one message, which then stands first. It lists the newest first: legacy, second, first.
  const second='[...document.querySelectorAll(".ov-dock li")].filter(e=>e.checkVisibility())[1]';
  await cdp.evalJs(`[...${second}.querySelectorAll("button")].find(b=>b.textContent==="Read messages").click()`);
  await waitFor(()=>run('return find(".edge-exchange-text")?.textContent==="Second hold"'),"Selected hold first");
  assert(focus.at(-1)==="second" && await run('return find(".edge-held-dest").textContent.includes("laptop · codex-app · second")'),"Wrong focus or destination");
  await run('window.confirm=msg=>{window.question=msg;return false};send().click()');
  assert(await run('return window.question.includes("machine:laptop:codex-app:second")') && !posts.length,"Cancel must leave the hold alone");
  await run('window.confirm=()=>true;send().click()');
  await waitFor(()=>posts.length===1,"Confirmed one held message");
  const post=posts[0];
  assert(post.path==="/api/peer-exchanges/second/continue" && post.method==="POST" &&
    post.body.exchangeId==="chain" && post.body.expectedPausedRevision===4,"Wrong approval target");
  // The messages are read again after that. Switching before then would check something else.
  await waitFor(()=>cdp.evalJs('document.body.textContent.includes("Queued one message for")'),"Messages read again");
  await run('find(".edge-activity-tab:last-child").click()');
  await waitFor(()=>run('return find(".edge-exchange-text")?.textContent==="Legacy hold"'),"Switch hub edge");
  assert(await run('return send().disabled && find(".edge-held-note").textContent.includes("before migration")') &&
    posts.length===1,"Imported hold must stay disabled");
  // With one pair there is no list, so its messages take the whole width.
  await cdp.evalJs("__ui.escape()");
  await waitFor(()=>cdp.evalJs('!document.querySelector(".ov-sheet")'),"Closed the history");
  edges.length=1;
  await cdp.evalJs(`__ui.click(".ov-talk button","More")`);
  await cdp.evalJs(`__ui.click("[role=menuitem]","Messages between agents")`);
  await waitFor(()=>run('return find(".single-edge .edge-exchange-text")!==null&&!find(".edge-activity-tab")'),"History of one pair");
  assert(await run('const body=find(".single-edge");return [...body.children].at(-1).offsetWidth>=body.clientWidth-1'),"The messages of one pair do not fill the sheet");
  console.log("PASS hub mail focus, destination, cancellation, exact approval, edge switching and legacy hold");
}
