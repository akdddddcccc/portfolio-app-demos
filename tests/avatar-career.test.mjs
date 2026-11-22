import test from 'node:test';
import assert from 'node:assert/strict';
import {contextFor,curatedLinks,demoReply} from '../lib/avatar/knowledge.mjs';
import {createProviders} from '../lib/avatar/providers.mjs';

test('Yuanbai origin and school WeChat use survive the summary limit, alongside team attribution',()=>{
  for(const lang of ['zh','en']){
    const {projects}=JSON.parse(contextFor('感知元白是什么来历？',[],lang));
    const summary=projects.find(p=>p.slug==='yuanbai').summary;
    assert.match(summary,/课程作业|course assignment/);
    assert.match(summary,/学院的微信公众号|official WeChat account/);
    assert.match(summary,/团队协作|team efforts/);
  }
  const reply=demoReply({message:'感知元白是课程作业吗？'});
  assert.match(reply.text,/老师认可.*微信公众号/);
  assert.equal(reply.links[0]?.slug,'yuanbai');
});

test('both live contexts carry reviewed career details and only real portfolio links',()=>{
  for(const lang of ['zh','en']){
    const data=JSON.parse(contextFor('具体呢？',[],lang)).careerCases;
    assert.equal(new Set(data.map(x=>x.topic)).size,data.length);
    assert.ok(data.length>=9);
    for(const entry of data){
      assert.deepEqual(Object.keys(entry).sort(),entry.project?['details','project','topic']:['details','topic']);
      if(entry.project)assert.equal(curatedLinks([entry.project],lang).length,1);
    }
    assert.doesNotMatch(JSON.stringify(data),/https?:|github\.com|@|100 套|30 套|5 分钟|CareerDB|船舶/);
    assert.ok(!data.some(x=>x.topic.includes('8 Mile')));
    const followup = JSON.parse(contextFor('那最后用了吗？',[{role:'user',content:'地下八英里那个海报做了什么？'}],lang)).careerCases;
    assert.match(followup.find(x=>x.topic.includes('8 Mile')).details,/未被采用|not adopted/);
  }
});
test('a vague second turn gets both prior turns and the specific evidence in the model request',async()=>{
  const history=[{role:'user',content:'在中天参与过什么？'},{role:'assistant',content:'他参与过收费站设备设计。'}];
  const provider=createProviders({DEEPSEEK_API_KEY:'test'},async(url,options)=>{
    const input=JSON.parse(options.body);
    assert.deepEqual(input.messages.slice(1,-1),history);
    assert.match(input.messages[0].content,/自助发卡机/);
    assert.match(input.messages[0].content,/协作贡献/);
    return Response.json({choices:[{message:{content:'有自助发卡机和自助缴费机。'}}]});
  });
  assert.equal((await provider.chat({message:'具体是哪几款？',history})).mode,'live');
});
test('local guide can expand an identified case without confusing it with contact info',()=>{
  assert.match(demoReply({message:'微信公众号助理怎么处理语音？'}).text,/最近的图片/);
  assert.match(demoReply({message:'具体做了什么？',history:[{role:'user',content:'河南中天'}]}).text,/岛尾/);
  assert.match(demoReply({message:'地下八英里的海报呢？'}).text,/未被采用/);
});
test('hobby-only questions get first-person context without unrelated career material or stale replies',async()=>{
  const history=[{role:'assistant',content:'地下八英里的海报方案没有被采用。'}];
  const hobbies=["运动","打篮球","说唱","音乐"];
  for(const message of ['陈沐阳平时喜欢做什么？','你有什么爱好？','设计之外喜欢做什么？']){
    assert.deepEqual(JSON.parse(contextFor(message,history,'zh')),{interests:hobbies});
    assert.match(demoReply({message,history}).text,/^我.*运动.*篮球.*说唱.*音乐/);
    assert.doesNotMatch(demoReply({message,history}).text,/公开资料|海报|摄影/);
  }
  const provider=createProviders({DEEPSEEK_API_KEY:'test'},async(url,options)=>{
    const input=JSON.parse(options.body);
    assert.equal(input.messages.length,2);
    assert.equal(input.messages[1].content,'你平时喜欢做什么？');
    assert.match(input.messages[0].content,/Speak naturally as 'I'/);
    assert.doesNotMatch(input.messages[0].content,/地下八英里|自助发卡机/);
    assert.equal(input.tools,undefined);
    return Response.json({choices:[{message:{content:'我喜欢打篮球，也喜欢说唱和音乐。'}}]});
  });
  assert.equal((await provider.chat({message:'陈沐阳平时喜欢做什么？',history,allowImage:true})).mode,'live');
  assert.ok(JSON.parse(contextFor('你平时的爱好和地下八英里那张海报有什么关系？',[],'zh')).careerCases.some(x=>x.topic.includes('8 Mile')));
  assert.deepEqual(JSON.parse(contextFor('What do you like to do in your free time?',[],'en')),{interests:['sports','playing basketball','rap','music']});
});
