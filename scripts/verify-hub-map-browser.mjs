// Same isolated normal-build origin as the message checks.
export async function verifyHubMap(server,cdp,waitFor,assert,setViewport,saveShot){
  const ws={id:"hub-travel",name:"Travel rehearsal",threadIds:[],mainId:null};
  const calls=[];
  const map={ws,revision:"old",links:[],findings:[],routes:[{node:"a",machine:"hub",pane:"codex-app:sender"}],
    ideas:[{id:"a",parentId:null,workstreamId:ws.id,name:"Data checks",status:"active",pending:null,description:"Review results"}]};
  await cdp.evalJs("document.querySelector('.hub-mail .idea-close').click()");
  await waitFor(()=>cdp.evalJs("!document.querySelector('.hub-mail .idea-close')"),"Closed message history");
  server.showHub({hubMailWorkstreams:[ws],hubCatalogRevision:"catalog"},(req,res,url)=>{
    if(!url.pathname.endsWith("/hub-map"))return false;
    let data="";
    req.on("data",c=>data+=c);
    req.on("end",()=>{
      const body=data?JSON.parse(data):null;
      calls.push({path:url.pathname,method:req.method,token:req.headers.authorization==="Bearer "+server.token,body});
      if(body){
        map.findings.push({text:body.edit.text,by:"user",node:"a",at:Date.now()});
        map.revision="new";
      }
      res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify(map));
    });
    return true;
  });
  const run=code=>cdp.evalJs(`(()=>{const find=s=>document.querySelector(".hub-mail "+s);${code}})()`);
  await waitFor(()=>run('return !!find("button[aria-expanded]") && document.querySelector(".atlas-rail-idea-name")?.textContent==="Travel rehearsal"'),"Mounted workspace");
  assert(await run('return !document.querySelector(".ws-toolbar")'),"Local workspace actions visible");
  await run('find("button[aria-expanded]").click()');
  await waitFor(()=>run('return !!find(".idea-node[aria-label^=Data]")'),"Hub map");
  await run('find(".idea-node[aria-label^=Data]").click()');
  await waitFor(()=>run('return find(".idea-panel")?.textContent.includes("codex-app:sender")'),"Mounted route");
  assert(await run('return !find(".coord-open,.no-coord,.add-idea,.edge-activity-trigger")'),"Local action exposed on hub map");
  await run('const f=find("textarea[name=finding]");f.value="Saved on hub";f.form.requestSubmit()');
  await waitFor(()=>run('return find(".idea-panel")?.innerText.includes("Saved on hub")'),"Finding saved");
  assert(calls.length===2&&calls.every(c=>c.token&&c.path==="/api/workstreams/hub-travel/hub-map")&&
    calls[0].method==="GET"&&calls[1].method==="POST"&&calls[1].body.revision==="old"&&
    calls[1].body.edit.node==="a"&&calls[1].body.edit.op==="finding","Map action used the wrong authority");
  for(const width of [1360,380]){
    await setViewport(cdp,width,850);
    await run('find(".idea-panel").scrollIntoView({block:"center"})');
    assert(await run('return find(".idea-panel").scrollWidth<=find(".idea-panel").clientWidth+1'),"Hub inspector overflow");
    assert(await run('return !find("[role=alert]") && !document.querySelector("[role=dialog]") && document.documentElement.scrollWidth<=innerWidth+1'),"Map is obscured or clipped");
    await saveShot(cdp,"hub-map-"+width);
  }
  console.log("PASS mounted desktop map inspection, scoped finding, wide and narrow views");
}
