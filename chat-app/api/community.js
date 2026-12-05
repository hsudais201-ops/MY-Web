import { neon } from "@neondatabase/serverless";
import { createHash, randomBytes } from "node:crypto";
const json=(res,data,status=200)=>res.status(status).setHeader("Cache-Control","no-store").json(data);
const clean=v=>String(v??"").trim(), key=v=>clean(v).toLowerCase(), validName=v=>clean(v).length>=2&&clean(v).length<=48;
const hash=v=>createHash("sha256").update(v).digest("hex");
function db(){if(!process.env.DATABASE_URL)throw new Error("DATABASE_URL is not configured.");return neon(process.env.DATABASE_URL)}
async function schema(sql){
 await sql`CREATE TABLE IF NOT EXISTS chat_sessions (username_key TEXT PRIMARY KEY, username TEXT NOT NULL, session_token_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`;
 await sql`CREATE TABLE IF NOT EXISTS communities (id TEXT PRIMARY KEY, name TEXT NOT NULL, invite_code TEXT UNIQUE NOT NULL, owner_key TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
 await sql`CREATE TABLE IF NOT EXISTS community_members (community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE, username_key TEXT NOT NULL, username TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(community_id,username_key))`;
 await sql`CREATE TABLE IF NOT EXISTS community_channels (id TEXT PRIMARY KEY, community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE, name TEXT NOT NULL, channel_type TEXT NOT NULL DEFAULT 'text', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
 await sql`CREATE TABLE IF NOT EXISTS community_messages (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES community_channels(id) ON DELETE CASCADE, community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE, sender_key TEXT NOT NULL, sender_name TEXT NOT NULL, body TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
 await sql`CREATE INDEX IF NOT EXISTS community_messages_channel_idx ON community_messages(channel_id,created_at DESC)`;
 await sql`CREATE TABLE IF NOT EXISTS voice_participants (community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE, channel_id TEXT NOT NULL REFERENCES community_channels(id) ON DELETE CASCADE, username_key TEXT NOT NULL, username TEXT NOT NULL, last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(channel_id,username_key))`;
 await sql`CREATE TABLE IF NOT EXISTS voice_signals (id BIGSERIAL PRIMARY KEY, community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE, channel_id TEXT NOT NULL REFERENCES community_channels(id) ON DELETE CASCADE, sender_key TEXT NOT NULL, receiver_key TEXT NOT NULL, signal_type TEXT NOT NULL, payload JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
 await sql`CREATE INDEX IF NOT EXISTS voice_signals_receiver_idx ON voice_signals(channel_id,receiver_key,id)`;
}
async function auth(sql,req){const username=clean(req.method==="GET"?req.query.username:req.body?.username),token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");if(!username||!token)return null;const rows=await sql`SELECT username,username_key FROM chat_sessions WHERE username_key=${key(username)} AND session_token_hash=${hash(token)} AND expires_at>NOW()`;return rows[0]||null}
async function member(sql,communityId,user){const rows=await sql`SELECT role FROM community_members WHERE community_id=${communityId} AND username_key=${user.username_key}`;return rows[0]||null}
export default async function handler(req,res){
 if(req.method==="OPTIONS")return res.status(204).end();
 if(!["GET","POST"].includes(req.method))return json(res,{error:"Method not allowed."},405);
 let sql;try{sql=db();await schema(sql)}catch(e){return json(res,{error:e.message||"Database unavailable."},503)}
 try{
  const user=await auth(sql,req);if(!user)return json(res,{error:"Your guest session expired. Sign in with your username again."},401);
  if(req.method==="GET"){
   const action=req.query.action;
   if(action==="list"){const rows=await sql`SELECT c.id,c.name,c.invite_code,c.owner_key,m.role,(SELECT COUNT(*)::int FROM community_members x WHERE x.community_id=c.id) AS member_count FROM communities c JOIN community_members m ON m.community_id=c.id WHERE m.username_key=${user.username_key} ORDER BY c.created_at DESC`;return json(res,{communities:rows})}
   const communityId=clean(req.query.communityId),m=await member(sql,communityId,user);if(!m)return json(res,{error:"You are not a member of this community."},403);
   if(action==="channels"){const channels=await sql`SELECT id,name,channel_type,created_at FROM community_channels WHERE community_id=${communityId} ORDER BY created_at`;const members=await sql`SELECT username,role FROM community_members WHERE community_id=${communityId} ORDER BY joined_at LIMIT 100`;return json(res,{channels,members,role:m.role})}
   if(action==="messages"){const channelId=clean(req.query.channelId),rows=await sql`SELECT id,sender_key,sender_name,body,created_at FROM community_messages WHERE community_id=${communityId} AND channel_id=${channelId} ORDER BY created_at DESC LIMIT 250`;return json(res,{messages:rows.reverse()})}
   if(action==="voice-state"){
    const channelId=clean(req.query.channelId),after=Math.max(0,Number(req.query.after)||0),exists=await sql`SELECT 1 FROM community_channels WHERE id=${channelId} AND community_id=${communityId} AND channel_type='voice'`;if(!exists.length)return json(res,{error:"Voice channel not found."},404);
    await sql`DELETE FROM voice_participants WHERE channel_id=${channelId} AND last_seen<NOW()-INTERVAL '35 seconds'`;
    const peers=await sql`SELECT username_key,username FROM voice_participants WHERE channel_id=${channelId} AND username_key<>${user.username_key} AND last_seen>NOW()-INTERVAL '35 seconds'`;
    const signals=await sql`SELECT id,sender_key,signal_type,payload,created_at FROM voice_signals WHERE channel_id=${channelId} AND receiver_key=${user.username_key} AND id>${after} AND created_at>NOW()-INTERVAL '2 minutes' ORDER BY id LIMIT 100`;
    return json(res,{peers,signals});
   }
   return json(res,{error:"Unknown action."},400);
  }
  const b=req.body&&typeof req.body==="object"?req.body:{},action=b.action;
  if(action==="create"){
   const name=clean(b.name);if(!validName(name))return json(res,{error:"Community names must be 2–48 characters."},400);
   const id=randomBytes(12).toString("hex"),invite=randomBytes(5).toString("hex").toUpperCase(),channelId=randomBytes(12).toString("hex");
   await sql`INSERT INTO communities(id,name,invite_code,owner_key) VALUES(${id},${name},${invite},${user.username_key})`;
   await sql`INSERT INTO community_members(community_id,username_key,username,role) VALUES(${id},${user.username_key},${user.username},'owner')`;
   await sql`INSERT INTO community_channels(id,community_id,name,channel_type) VALUES(${channelId},${id},'general','text')`;
   return json(res,{ok:true,id,name,inviteCode:invite},201);
  }
  if(action==="join"){
   const invite=clean(b.inviteCode).toUpperCase(),rows=await sql`SELECT id,name FROM communities WHERE invite_code=${invite}`;if(!rows.length)return json(res,{error:"Invite code not found."},404);
   await sql`INSERT INTO community_members(community_id,username_key,username,role) VALUES(${rows[0].id},${user.username_key},${user.username},'member') ON CONFLICT DO NOTHING`;
   return json(res,{ok:true,...rows[0]});
  }
  const communityId=clean(b.communityId),m=await member(sql,communityId,user);if(!m)return json(res,{error:"You are not a member of this community."},403);
  if(action==="voice-join"||action==="voice-leave"){
   const channelId=clean(b.channelId),exists=await sql`SELECT 1 FROM community_channels WHERE id=${channelId} AND community_id=${communityId} AND channel_type='voice'`;if(!exists.length)return json(res,{error:"Voice channel not found."},404);
   if(action==="voice-join"){await sql`INSERT INTO voice_participants(community_id,channel_id,username_key,username,last_seen) VALUES(${communityId},${channelId},${user.username_key},${user.username},NOW()) ON CONFLICT(channel_id,username_key) DO UPDATE SET last_seen=NOW(),username=EXCLUDED.username`;return json(res,{ok:true})}
   await sql`DELETE FROM voice_participants WHERE channel_id=${channelId} AND username_key=${user.username_key}`;await sql`DELETE FROM voice_signals WHERE channel_id=${channelId} AND (sender_key=${user.username_key} OR receiver_key=${user.username_key})`;return json(res,{ok:true});
  }
  if(action==="voice-signal"){
   const channelId=clean(b.channelId),receiver=clean(b.receiver),type=clean(b.signalType),payload=b.payload;
   if(!["offer","answer","ice","leave"].includes(type)||!payload||typeof payload!=="object")return json(res,{error:"Invalid voice signal."},400);
   const active=await sql`SELECT 1 FROM voice_participants WHERE channel_id=${channelId} AND community_id=${communityId} AND username_key=${user.username_key} AND last_seen>NOW()-INTERVAL '35 seconds'`;
   const target=await sql`SELECT 1 FROM voice_participants WHERE channel_id=${channelId} AND community_id=${communityId} AND username_key=${receiver} AND last_seen>NOW()-INTERVAL '35 seconds'`;
   if(!active.length||!target.length)return json(res,{error:"Voice participant is no longer connected."},409);
   await sql`INSERT INTO voice_signals(community_id,channel_id,sender_key,receiver_key,signal_type,payload) VALUES(${communityId},${channelId},${user.username_key},${receiver},${type},${JSON.stringify(payload)}::jsonb)`;return json(res,{ok:true},201);
  }
  if(action==="member-admin"){
   const target=key(b.target),operation=clean(b.operation),newRole=clean(b.role);
   if(!target||target===user.username_key)return json(res,{error:"You cannot manage your own membership here."},400);
   const rows=await sql`SELECT username,role FROM community_members WHERE community_id=${communityId} AND username_key=${target}`;
   if(!rows.length)return json(res,{error:"That member is no longer in this community."},404);
   const targetRole=rows[0].role;
   if(operation==="role"){
    if(m.role!=="owner")return json(res,{error:"Only the community owner can change member roles."},403);
    if(targetRole==="owner"||!["admin","member"].includes(newRole))return json(res,{error:"That role change is not allowed."},400);
    await sql`UPDATE community_members SET role=${newRole} WHERE community_id=${communityId} AND username_key=${target}`;
    return json(res,{ok:true,role:newRole});
   }
   if(operation==="kick"){
    if(!["owner","admin"].includes(m.role))return json(res,{error:"You do not have permission to remove members."},403);
    if(targetRole==="owner"||(m.role==="admin"&&targetRole!=="member"))return json(res,{error:"You cannot remove this member."},403);
    await sql`DELETE FROM voice_participants WHERE community_id=${communityId} AND username_key=${target}`;
    await sql`DELETE FROM voice_signals WHERE community_id=${communityId} AND (sender_key=${target} OR receiver_key=${target})`;
    await sql`DELETE FROM community_members WHERE community_id=${communityId} AND username_key=${target}`;
    return json(res,{ok:true});
   }
   return json(res,{error:"Unknown member action."},400);
  }
  if(action==="channel"){
   if(!["owner","admin"].includes(m.role))return json(res,{error:"Only community admins can create channels."},403);
   const name=clean(b.name).toLowerCase().replace(/[^\p{L}\p{N}-]+/gu,"-").replace(/^-|-$/g,"").slice(0,48),channelType=b.channelType==="voice"?"voice":"text";if(name.length<2)return json(res,{error:"Enter a channel name with at least 2 characters."},400);
   const id=randomBytes(12).toString("hex");await sql`INSERT INTO community_channels(id,community_id,name,channel_type) VALUES(${id},${communityId},${name},${channelType})`;return json(res,{ok:true,id,name,channelType},201);
  }
  if(action==="send"){
   const channelId=clean(b.channelId),body=clean(b.body);if(body.length<1||body.length>3000)return json(res,{error:"Messages must be 1–3,000 characters."},400);
   const exists=await sql`SELECT 1 FROM community_channels WHERE id=${channelId} AND community_id=${communityId}`;if(!exists.length)return json(res,{error:"Channel not found."},404);
   const rate=await sql`SELECT COUNT(*)::int AS total FROM community_messages WHERE sender_key=${user.username_key} AND created_at>NOW()-INTERVAL '1 minute'`;if(rate[0].total>=30)return json(res,{error:"Slow down and try again in a minute."},429);
   const id=randomBytes(12).toString("hex");await sql`INSERT INTO community_messages(id,channel_id,community_id,sender_key,sender_name,body) VALUES(${id},${channelId},${communityId},${user.username_key},${user.username},${body})`;return json(res,{ok:true,id},201);
  }
  return json(res,{error:"Unknown action."},400);
 }catch(e){console.error("Community API error",e);return json(res,{error:"The community service could not complete that request."},500)}
}