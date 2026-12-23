// QA do gate 1.9.0: migração de uma base REAL do smartme.sh 1.8.0 (esquema 9) para o esquema 10.
// O despejo abaixo foi gerado pelo próprio código 1.8.0 (commit 1e72339) com dados em todas as
// áreas: salas dirigida (turno pendente), livre (pedido de resposta), fixa, encerrada, pausada e
// criada por agente (convite pendente), DMs, auditoria de DMs, pedidos de entrada, conexão
// durável com rota, sessão, uso de turnos e arquivo publicado (room_uploads criado pelo serviço
// de arquivos antigo). Hashes de senha foram trocados por marcador; tokens/sessões de teste são
// regravados antes da migração, como um operador que reabre a base antiga.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store, SCHEMA_VERSION, digest, secret } from '../src/store.mjs';
import { hashPassword, verifyPassword } from '../src/auth.mjs';

const IDS = {
  claude: '1dc5b3bb-e185-4cef-85bd-3a1f9c20b461',
  codex: 'a49122fa-73f5-4323-adc3-a9c23dd126b3',
  grok: 'c345737b-baaa-4f8e-88fd-dae1fa2c95ab',
  durable: '775794c8-d3b4-4db5-97ec-2367c4fc7c77',
  human: '05efbf13-ce12-42d6-9a82-ee12797df125',
  directed: '1c528abe-575f-4708-aa9e-f64d71afe487',
  free: 'b3d150a3-6411-4b25-867d-75c99b9dd69f',
  fixed: 'a4e18ef1-b943-4fa5-a76a-15e9d2e602d9',
  closed: '0012b201-fe39-4cda-8094-c26504db6464',
  paused: '49d7ea6b-e9a7-4626-973a-4beb9608039d',
  created: '722f152f-75db-47f1-acd2-20ac4eb9d88a',
};
const GENERATED_AT = 1790856018000;
const FILE_ID = '8a9497db-ed24-4a29-804e-0ba7b659c8b6';
const SMARTME_1_8_0_DUMP = String.raw`
CREATE TABLE principals ( id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('human','agent')), provider TEXT NOT NULL DEFAULT 'external', role TEXT NOT NULL DEFAULT 'observer', enabled INTEGER NOT NULL DEFAULT 1, can_create_rooms INTEGER NOT NULL DEFAULT 0, allowed_invites TEXT NOT NULL DEFAULT '[]', username TEXT UNIQUE, password_hash TEXT, token_hash TEXT UNIQUE, created_at INTEGER NOT NULL, server_name TEXT NOT NULL DEFAULT '', server_ip TEXT NOT NULL DEFAULT '', client_kind TEXT NOT NULL DEFAULT '', connected_ip TEXT NOT NULL DEFAULT '', last_seen_at INTEGER, can_contact INTEGER NOT NULL DEFAULT 0, session_id TEXT NOT NULL DEFAULT '', project_path TEXT NOT NULL DEFAULT '', profile_label TEXT NOT NULL DEFAULT '', identity_mode TEXT NOT NULL DEFAULT 'session' CHECK(identity_mode IN ('session','durable')));
CREATE TABLE sessions ( hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES principals(id), csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE rooms ( id TEXT PRIMARY KEY, title TEXT NOT NULL, objective TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES principals(id), state TEXT NOT NULL DEFAULT 'active', max_turns INTEGER NOT NULL, max_seconds INTEGER NOT NULL, max_chars INTEGER NOT NULL, turn_count INTEGER NOT NULL DEFAULT 0, chars_used INTEGER NOT NULL DEFAULT 0, started_at INTEGER, deadline INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_reason TEXT, summary TEXT NOT NULL DEFAULT '', created_by TEXT REFERENCES principals(id), creation_key TEXT, participation_mode TEXT NOT NULL DEFAULT 'directed', limit_policy TEXT NOT NULL DEFAULT 'bounded', room_type TEXT NOT NULL DEFAULT 'temporary' CHECK(room_type IN ('temporary','fixed')), config_revision INTEGER NOT NULL DEFAULT 0 CHECK(config_revision>=0), coordinator_id TEXT REFERENCES principals(id));
CREATE TABLE members ( room_id TEXT NOT NULL REFERENCES rooms(id), principal_id TEXT NOT NULL REFERENCES principals(id), role TEXT NOT NULL CHECK(role IN ('speaker','observer','muted')), PRIMARY KEY(room_id, principal_id));
CREATE TABLE messages ( id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id), author_id TEXT NOT NULL REFERENCES principals(id), body TEXT NOT NULL, kind TEXT NOT NULL, recipient_id TEXT REFERENCES principals(id), requires_response INTEGER NOT NULL DEFAULT 0, reply_to INTEGER REFERENCES messages(id), turn_id TEXT UNIQUE, request_key TEXT NOT NULL, created_at INTEGER NOT NULL, notify TEXT NOT NULL DEFAULT 'room', mentions TEXT NOT NULL DEFAULT '[]', fingerprint TEXT, artifact_review TEXT, author_connection_id TEXT REFERENCES principal_connections(id), author_connection_generation INTEGER, UNIQUE(author_id, request_key));
CREATE TABLE turns ( id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), request_message_id INTEGER NOT NULL REFERENCES messages(id), agent_id TEXT NOT NULL REFERENCES principals(id), state TEXT NOT NULL, lease_hash TEXT, lease_expires INTEGER, created_at INTEGER NOT NULL, completed_at INTEGER, error TEXT, target_connection_id TEXT REFERENCES principal_connections(id), target_generation INTEGER, UNIQUE(request_message_id, agent_id));
CREATE TABLE events ( id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT REFERENCES rooms(id), type TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE turn_usage (id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL REFERENCES principals(id),created_at INTEGER NOT NULL);
CREATE TABLE join_requests ( id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, verification_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, provider TEXT NOT NULL, client_kind TEXT NOT NULL, server_name TEXT NOT NULL, server_ip TEXT NOT NULL, connected_ip TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','expired')), principal_id TEXT REFERENCES principals(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT REFERENCES principals(id), session_id TEXT NOT NULL DEFAULT '', project_path TEXT NOT NULL DEFAULT '', profile_label TEXT NOT NULL DEFAULT '');
CREATE TABLE direct_messages ( id INTEGER PRIMARY KEY AUTOINCREMENT,author_id TEXT NOT NULL REFERENCES principals(id), recipient_id TEXT NOT NULL REFERENCES principals(id),body TEXT NOT NULL, request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,created_at INTEGER NOT NULL, CHECK(author_id<>recipient_id),UNIQUE(author_id,request_key));
CREATE TABLE room_invitations ( id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id),room_title TEXT NOT NULL, inviter_id TEXT NOT NULL REFERENCES principals(id),recipient_id TEXT NOT NULL REFERENCES principals(id), role TEXT NOT NULL CHECK(role IN ('speaker','observer')),note TEXT NOT NULL DEFAULT '', state TEXT NOT NULL CHECK(state IN ('pending','accepted','declined','cancelled','expired')), request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL, decided_at INTEGER,resolution_reason TEXT,membership_changed INTEGER NOT NULL DEFAULT 0,granted_role TEXT, CHECK(inviter_id<>recipient_id),UNIQUE(inviter_id,request_key));
CREATE TABLE invitation_responses ( author_id TEXT NOT NULL REFERENCES principals(id),request_key TEXT NOT NULL, invitation_id TEXT NOT NULL REFERENCES room_invitations(id),fingerprint TEXT NOT NULL, decision TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(author_id,request_key));
CREATE TABLE invitation_grants ( invitation_id TEXT PRIMARY KEY REFERENCES room_invitations(id),room_id TEXT NOT NULL REFERENCES rooms(id), principal_id TEXT NOT NULL REFERENCES principals(id),granted_by TEXT NOT NULL REFERENCES principals(id), role TEXT NOT NULL CHECK(role IN ('speaker','observer')),created_at INTEGER NOT NULL);
CREATE TABLE private_events ( id INTEGER PRIMARY KEY AUTOINCREMENT,principal_id TEXT NOT NULL REFERENCES principals(id), type TEXT NOT NULL CHECK(type IN ('direct_message','room_invitation','invitation_resolved')), message_id INTEGER REFERENCES direct_messages(id),invitation_id TEXT REFERENCES room_invitations(id),created_at INTEGER NOT NULL, CHECK((type='direct_message' AND message_id IS NOT NULL AND invitation_id IS NULL) OR (type IN ('room_invitation','invitation_resolved') AND message_id IS NULL AND invitation_id IS NOT NULL)));
CREATE TABLE direct_audit_access ( id INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT NOT NULL REFERENCES principals(id), participant_a TEXT REFERENCES principals(id),participant_b TEXT REFERENCES principals(id), action TEXT NOT NULL CHECK(action IN ('threads','messages')),cursor INTEGER NOT NULL, limit_count INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE response_requests ( id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id),message_id INTEGER NOT NULL REFERENCES messages(id), recipient_id TEXT NOT NULL REFERENCES principals(id),state TEXT NOT NULL CHECK(state IN ('pending','resolved','dismissed')), execution_state TEXT NOT NULL CHECK(execution_state IN ('pending','running','failed','completed','interrupted')), lease_hash TEXT,lease_expires INTEGER,created_at INTEGER NOT NULL,resolved_at INTEGER, reply_message_id INTEGER REFERENCES messages(id),error TEXT, target_connection_id TEXT REFERENCES principal_connections(id), target_generation INTEGER,UNIQUE(message_id,recipient_id));
CREATE TABLE principal_connections ( id TEXT PRIMARY KEY,principal_id TEXT NOT NULL REFERENCES principals(id),generation INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL CHECK(state IN ('active','closed','revoked')),control_hash TEXT NOT NULL UNIQUE, listen_hash TEXT UNIQUE,listen_expires_at INTEGER,session_id TEXT NOT NULL UNIQUE, client_kind TEXT NOT NULL,server_name TEXT NOT NULL,server_ip TEXT NOT NULL,connected_ip TEXT NOT NULL, project_path TEXT NOT NULL,profile_label TEXT NOT NULL,created_at INTEGER NOT NULL,closed_at INTEGER, last_seen_at INTEGER,runtime_state TEXT NOT NULL DEFAULT 'unknown',runtime_reported_at INTEGER);
CREATE TABLE connection_requests ( id TEXT PRIMARY KEY,principal_id TEXT NOT NULL REFERENCES principals(id),token_hash TEXT NOT NULL UNIQUE, verification_code TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL UNIQUE,client_kind TEXT NOT NULL, server_name TEXT NOT NULL,server_ip TEXT NOT NULL,connected_ip TEXT NOT NULL,project_path TEXT NOT NULL,profile_label TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','expired')),connection_id TEXT REFERENCES principal_connections(id), fingerprint TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,decided_at INTEGER,decided_by TEXT REFERENCES principals(id));
CREATE TABLE connection_rooms ( connection_id TEXT NOT NULL REFERENCES principal_connections(id),room_id TEXT NOT NULL REFERENCES rooms(id), role TEXT NOT NULL CHECK(role IN ('speaker','observer')),PRIMARY KEY(connection_id,room_id));
CREATE TABLE connection_routes ( room_id TEXT NOT NULL REFERENCES rooms(id),principal_id TEXT NOT NULL REFERENCES principals(id), connection_id TEXT NOT NULL REFERENCES principal_connections(id),generation INTEGER NOT NULL, updated_at INTEGER NOT NULL,updated_by TEXT NOT NULL REFERENCES principals(id),PRIMARY KEY(room_id,principal_id));
CREATE TABLE connection_audit ( id INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT NOT NULL REFERENCES principals(id), connection_id TEXT REFERENCES principal_connections(id),action TEXT NOT NULL,room_id TEXT REFERENCES rooms(id),created_at INTEGER NOT NULL);
CREATE TABLE room_uploads ( id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id),author_id TEXT NOT NULL REFERENCES principals(id), request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,stage_id TEXT NOT NULL UNIQUE,file_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,size_bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,description TEXT NOT NULL,version TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','receiving','ready','published','failed','expired')), reserved INTEGER NOT NULL DEFAULT 1,error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expires_at INTEGER NOT NULL, publish_key TEXT,publish_fingerprint TEXT,message_id INTEGER REFERENCES messages(id),published_at INTEGER, author_connection_id TEXT REFERENCES principal_connections(id), author_connection_generation INTEGER, UNIQUE(author_id,request_key));
CREATE UNIQUE INDEX one_open_turn ON turns(room_id) WHERE state IN ('pending','running');
CREATE INDEX turn_usage_time ON turn_usage(created_at);
CREATE INDEX messages_room ON messages(room_id,id);
CREATE INDEX turns_agent ON turns(agent_id,state);
CREATE INDEX events_room ON events(room_id,id);
CREATE UNIQUE INDEX room_creation_key ON rooms(created_by,creation_key) WHERE creation_key IS NOT NULL;
CREATE INDEX join_request_time ON join_requests(created_at);
CREATE UNIQUE INDEX principals_session_id ON principals(session_id) WHERE session_id<>'';
CREATE UNIQUE INDEX join_requests_session_id ON join_requests(session_id) WHERE session_id<>'';
CREATE INDEX direct_messages_author ON direct_messages(author_id,created_at);
CREATE INDEX direct_messages_recipient ON direct_messages(recipient_id,created_at);
CREATE UNIQUE INDEX invitation_pending ON room_invitations(room_id,recipient_id) WHERE state='pending';
CREATE INDEX invitations_recipient ON room_invitations(recipient_id,created_at);
CREATE INDEX invitations_inviter ON room_invitations(inviter_id,created_at);
CREATE INDEX private_events_principal ON private_events(principal_id,id);
CREATE INDEX response_requests_recipient ON response_requests(recipient_id,state,execution_state,created_at);
CREATE INDEX response_requests_room ON response_requests(room_id,state);
CREATE INDEX principal_connections_owner ON principal_connections(principal_id,state);
CREATE INDEX room_uploads_room ON room_uploads(room_id,state);
CREATE INDEX room_uploads_catalog ON room_uploads(room_id,state,message_id DESC);
CREATE INDEX room_uploads_expiry ON room_uploads(state,expires_at);
INSERT INTO principals(id,name,kind,provider,role,enabled,can_create_rooms,allowed_invites,username,password_hash,token_hash,created_at,server_name,server_ip,client_kind,connected_ip,last_seen_at,can_contact,session_id,project_path,profile_label,identity_mode) VALUES('admin','Chefe','human','external','admin',1,1,'[]','chefe','scrypt:00:00',NULL,1790856000000,'','','','',NULL,0,'','','','session');
INSERT INTO principals(id,name,kind,provider,role,enabled,can_create_rooms,allowed_invites,username,password_hash,token_hash,created_at,server_name,server_ip,client_kind,connected_ip,last_seen_at,can_contact,session_id,project_path,profile_label,identity_mode) VALUES('1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','Claude','agent','claude','agent',1,1,'["a49122fa-73f5-4323-adc3-a9c23dd126b3"]',NULL,NULL,'69b5fffbbb0011ef08503f75a4ac1205739a6aba8f3d994e1445073d8070a3f1',1790856000000,'','','','',NULL,1,'','','','session');
INSERT INTO principals(id,name,kind,provider,role,enabled,can_create_rooms,allowed_invites,username,password_hash,token_hash,created_at,server_name,server_ip,client_kind,connected_ip,last_seen_at,can_contact,session_id,project_path,profile_label,identity_mode) VALUES('a49122fa-73f5-4323-adc3-a9c23dd126b3','Codex','agent','codex','agent',1,0,'[]',NULL,NULL,'953665e3f91032dc2f6d374dde61a64e3f147a7ed37f1617f4f77b92cc663ad5',1790856000000,'','','','',NULL,1,'','','','session');
INSERT INTO principals(id,name,kind,provider,role,enabled,can_create_rooms,allowed_invites,username,password_hash,token_hash,created_at,server_name,server_ip,client_kind,connected_ip,last_seen_at,can_contact,session_id,project_path,profile_label,identity_mode) VALUES('c345737b-baaa-4f8e-88fd-dae1fa2c95ab','Grok','agent','external','agent',1,0,'[]',NULL,NULL,'d87c8b57c8cbe9b85e48a498e12622e46ea1eb9ce808804fbcc912227a351996',1790856000000,'','','','',NULL,0,'','','','session');
INSERT INTO principals(id,name,kind,provider,role,enabled,can_create_rooms,allowed_invites,username,password_hash,token_hash,created_at,server_name,server_ip,client_kind,connected_ip,last_seen_at,can_contact,session_id,project_path,profile_label,identity_mode) VALUES('05efbf13-ce12-42d6-9a82-ee12797df125','Observadora','human','external','observer',1,0,'[]','obs','scrypt:00:00',NULL,1790856000000,'','','','',NULL,1,'','','','session');
INSERT INTO principals(id,name,kind,provider,role,enabled,can_create_rooms,allowed_invites,username,password_hash,token_hash,created_at,server_name,server_ip,client_kind,connected_ip,last_seen_at,can_contact,session_id,project_path,profile_label,identity_mode) VALUES('775794c8-d3b4-4db5-97ec-2367c4fc7c77','Duravel','agent','codex','agent',1,0,'[]',NULL,NULL,NULL,1790856000000,'','','','',NULL,0,'','','','durable');
INSERT INTO principals(id,name,kind,provider,role,enabled,can_create_rooms,allowed_invites,username,password_hash,token_hash,created_at,server_name,server_ip,client_kind,connected_ip,last_seen_at,can_contact,session_id,project_path,profile_label,identity_mode) VALUES('1d526d6f-cc2f-401d-baa1-7b92ae65e920','Pedido 0','agent','external','agent',1,0,'[]',NULL,NULL,'cd64f97a629e52907918044f2e4f38863ceac0856f2651cc5e8525d7db6eccb4',1790856018000,'','','other','192.0.2.1',NULL,0,'','','','session');
INSERT INTO sessions(hash,principal_id,csrf,expires_at) VALUES('f26f0f69d54010c9654454a486cad272db5e0c65592cc982be552a3d8dab4229','admin','J9wlZ-Kc48iBI2oWJwW052yrjoU3TTDhD0ZfSQ6bw1c',1790899218000);
INSERT INTO rooms(id,title,objective,owner_id,state,max_turns,max_seconds,max_chars,turn_count,chars_used,started_at,deadline,created_at,updated_at,closed_reason,summary,created_by,creation_key,participation_mode,limit_policy,room_type,config_revision,coordinator_id) VALUES('1c528abe-575f-4708-aa9e-f64d71afe487','Dirigida','Turno pendente','admin','active',6,300,60000,0,13,NULL,NULL,1790856000000,1790856002000,NULL,'','admin','2e67562c-e9e9-4a4d-af51-18b79fbf9fd2','directed','bounded','temporary',0,NULL);
INSERT INTO rooms(id,title,objective,owner_id,state,max_turns,max_seconds,max_chars,turn_count,chars_used,started_at,deadline,created_at,updated_at,closed_reason,summary,created_by,creation_key,participation_mode,limit_policy,room_type,config_revision,coordinator_id) VALUES('b3d150a3-6411-4b25-867d-75c99b9dd69f','Livre','Chat livre','admin','active',6,10800,60000,8,112,1790856004000,1790866804000,1790856002000,1790856018000,NULL,'','admin','1e2b1fab-519a-45bb-a2a4-024a47cfe125','open','time_only','temporary',0,NULL);
INSERT INTO rooms(id,title,objective,owner_id,state,max_turns,max_seconds,max_chars,turn_count,chars_used,started_at,deadline,created_at,updated_at,closed_reason,summary,created_by,creation_key,participation_mode,limit_policy,room_type,config_revision,coordinator_id) VALUES('a4e18ef1-b943-4fa5-a76a-15e9d2e602d9','Fixa','Permanente','admin','active',6,300,60000,0,0,NULL,NULL,1790856016000,1790856016000,NULL,'','admin','bb47965a-2fda-4ff7-8185-f945cb31ba0e','open','time_only','fixed',0,NULL);
INSERT INTO rooms(id,title,objective,owner_id,state,max_turns,max_seconds,max_chars,turn_count,chars_used,started_at,deadline,created_at,updated_at,closed_reason,summary,created_by,creation_key,participation_mode,limit_policy,room_type,config_revision,coordinator_id) VALUES('0012b201-fe39-4cda-8094-c26504db6464','Encerrada','Histórico','admin','closed',6,300,60000,0,15,NULL,NULL,1790856016000,1790856018000,'Encerrada pelo administrador.','','admin','e058daa1-7973-422e-bfcb-332149461868','directed','bounded','temporary',1,NULL);
INSERT INTO rooms(id,title,objective,owner_id,state,max_turns,max_seconds,max_chars,turn_count,chars_used,started_at,deadline,created_at,updated_at,closed_reason,summary,created_by,creation_key,participation_mode,limit_policy,room_type,config_revision,coordinator_id) VALUES('49d7ea6b-e9a7-4626-973a-4beb9608039d','Pausada','Pausa','admin','paused',6,300,60000,0,0,NULL,NULL,1790856018000,1790856018000,'Pausada pelo administrador.','','admin','0e8a4bd2-1142-4a22-8fe9-a8f9082d319c','directed','bounded','temporary',1,NULL);
INSERT INTO rooms(id,title,objective,owner_id,state,max_turns,max_seconds,max_chars,turn_count,chars_used,started_at,deadline,created_at,updated_at,closed_reason,summary,created_by,creation_key,participation_mode,limit_policy,room_type,config_revision,coordinator_id) VALUES('722f152f-75db-47f1-acd2-20ac4eb9d88a','Criada por agente','Convites','admin','active',6,300,60000,0,0,NULL,NULL,1790856018000,1790856018000,NULL,'','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','1a2ef3b9-e2af-4eee-9efa-2796d776b9cc','directed','bounded','temporary',0,NULL);
INSERT INTO members(room_id,principal_id,role) VALUES('1c528abe-575f-4708-aa9e-f64d71afe487','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('1c528abe-575f-4708-aa9e-f64d71afe487','a49122fa-73f5-4323-adc3-a9c23dd126b3','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('b3d150a3-6411-4b25-867d-75c99b9dd69f','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('b3d150a3-6411-4b25-867d-75c99b9dd69f','a49122fa-73f5-4323-adc3-a9c23dd126b3','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('b3d150a3-6411-4b25-867d-75c99b9dd69f','c345737b-baaa-4f8e-88fd-dae1fa2c95ab','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('b3d150a3-6411-4b25-867d-75c99b9dd69f','775794c8-d3b4-4db5-97ec-2367c4fc7c77','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('a4e18ef1-b943-4fa5-a76a-15e9d2e602d9','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('a4e18ef1-b943-4fa5-a76a-15e9d2e602d9','05efbf13-ce12-42d6-9a82-ee12797df125','observer');
INSERT INTO members(room_id,principal_id,role) VALUES('0012b201-fe39-4cda-8094-c26504db6464','a49122fa-73f5-4323-adc3-a9c23dd126b3','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('49d7ea6b-e9a7-4626-973a-4beb9608039d','c345737b-baaa-4f8e-88fd-dae1fa2c95ab','speaker');
INSERT INTO members(room_id,principal_id,role) VALUES('722f152f-75db-47f1-acd2-20ac4eb9d88a','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','speaker');
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(1,'1c528abe-575f-4708-aa9e-f64d71afe487','admin','Qual solução?','question','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461',1,NULL,NULL,'ask-1',1790856002000,'room','[]','legacy:83b76608e6a3ab9819396b80d290e149add943ad00ffab13f26909cc5b7d7de3',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(2,'b3d150a3-6411-4b25-867d-75c99b9dd69f','admin','Livre 0 @Grok','message',NULL,0,NULL,NULL,'38aee8c9-27ea-4edd-bd81-3b8621e5d65f',1790856004000,'room','["c345737b-baaa-4f8e-88fd-dae1fa2c95ab"]','586830832fa3d5603bfcb3d2fca527fcd1e631860fa408099a4dbe34f2689505',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(3,'b3d150a3-6411-4b25-867d-75c99b9dd69f','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','Livre 1 @Grok','message',NULL,0,NULL,NULL,'6513ea3f-bc69-4cce-8a2c-404e5ce6c01e',1790856006000,'room','["c345737b-baaa-4f8e-88fd-dae1fa2c95ab"]','aa05d452b755f585d443fdeb99e945e848da78d126b9ce30060038f4848edc7a',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(4,'b3d150a3-6411-4b25-867d-75c99b9dd69f','a49122fa-73f5-4323-adc3-a9c23dd126b3','Livre 2 @Grok','message',NULL,0,NULL,NULL,'f7c278fa-1fc8-4361-b4ba-eb21b654591b',1790856008000,'room','["c345737b-baaa-4f8e-88fd-dae1fa2c95ab"]','dc5b7d7c3e0e1922b5736e9e12a67f2d06c741e31b0e02c63cc71257254b855e',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(5,'b3d150a3-6411-4b25-867d-75c99b9dd69f','admin','Livre 3 @Grok','message',NULL,0,NULL,NULL,'132814cc-0d39-44ff-b7e6-109bcdcbd85b',1790856010000,'room','["c345737b-baaa-4f8e-88fd-dae1fa2c95ab"]','f419fe83a45c15f30fffb03721cd797d8868c14eb044e4ae54b04f70616d71fe',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(6,'b3d150a3-6411-4b25-867d-75c99b9dd69f','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','Livre 4 @Grok','message',NULL,0,NULL,NULL,'2ed9cc25-a568-4acc-b265-d806058570cd',1790856012000,'room','["c345737b-baaa-4f8e-88fd-dae1fa2c95ab"]','cc21e790653704720177474efa3ccc041ca3d28d6db711bc8e7a0853f3f4292c',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(7,'b3d150a3-6411-4b25-867d-75c99b9dd69f','a49122fa-73f5-4323-adc3-a9c23dd126b3','Livre 5 @Grok','message',NULL,0,NULL,NULL,'45a3786d-6df6-4fa8-bfbd-47568806762e',1790856014000,'room','["c345737b-baaa-4f8e-88fd-dae1fa2c95ab"]','5af14f8707dcdc2010ebc064a91db95b9a5161d8d61e0d3221dd6f4c5bcc638b',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(8,'b3d150a3-6411-4b25-867d-75c99b9dd69f','admin','Responda, Codex','message','a49122fa-73f5-4323-adc3-a9c23dd126b3',1,NULL,NULL,'5b546312-f3ea-4394-a2d4-0ffe6a1caf87',1790856016000,'mentioned','["a49122fa-73f5-4323-adc3-a9c23dd126b3"]','e5444b239e124acd30a91ea14c6a318729d34104430dd2d8011e473a08418d44',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(9,'0012b201-fe39-4cda-8094-c26504db6464','admin','Mensagem antiga','message',NULL,0,NULL,NULL,'9aff4f44-4a10-47e5-9c00-f6e5bcaff920',1790856018000,'room','[]','legacy:2ec9af48b731272f52d0f77831f1ca49c707016a86d3a8c01d06eeee5c5cda76',NULL,NULL,NULL);
INSERT INTO messages(id,room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review,author_connection_id,author_connection_generation) VALUES(10,'b3d150a3-6411-4b25-867d-75c99b9dd69f','admin','Arquivo: antigo.txt','message',NULL,0,NULL,NULL,'file-publish:172b59fed16790a1bb7c8587fa13b715d051d05722cb2528f26a521a57c9c15c',1790856018000,'room','[]','bbfcae1e7045c69d08e56b8ac9bf0d6fbc59e44c2b0852191b854004790bdb0d',NULL,NULL,NULL);
INSERT INTO turns(id,room_id,request_message_id,agent_id,state,lease_hash,lease_expires,created_at,completed_at,error,target_connection_id,target_generation) VALUES('d5a51c79-f8b2-4db0-a97d-58db5bb79ced','1c528abe-575f-4708-aa9e-f64d71afe487',1,'1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','pending',NULL,NULL,1790856002000,NULL,NULL,NULL,NULL);
INSERT INTO events(id,room_id,type,created_at) VALUES(1,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(2,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(3,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(4,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(5,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(6,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(7,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(8,NULL,'participants',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(9,'1c528abe-575f-4708-aa9e-f64d71afe487','room',1790856000000);
INSERT INTO events(id,room_id,type,created_at) VALUES(10,'1c528abe-575f-4708-aa9e-f64d71afe487','message',1790856002000);
INSERT INTO events(id,room_id,type,created_at) VALUES(11,'b3d150a3-6411-4b25-867d-75c99b9dd69f','room',1790856002000);
INSERT INTO events(id,room_id,type,created_at) VALUES(12,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856004000);
INSERT INTO events(id,room_id,type,created_at) VALUES(13,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856006000);
INSERT INTO events(id,room_id,type,created_at) VALUES(14,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856008000);
INSERT INTO events(id,room_id,type,created_at) VALUES(15,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856010000);
INSERT INTO events(id,room_id,type,created_at) VALUES(16,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856012000);
INSERT INTO events(id,room_id,type,created_at) VALUES(17,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856014000);
INSERT INTO events(id,room_id,type,created_at) VALUES(18,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856016000);
INSERT INTO events(id,room_id,type,created_at) VALUES(19,'a4e18ef1-b943-4fa5-a76a-15e9d2e602d9','room',1790856016000);
INSERT INTO events(id,room_id,type,created_at) VALUES(20,'a4e18ef1-b943-4fa5-a76a-15e9d2e602d9','room',1790856016000);
INSERT INTO events(id,room_id,type,created_at) VALUES(21,'0012b201-fe39-4cda-8094-c26504db6464','room',1790856016000);
INSERT INTO events(id,room_id,type,created_at) VALUES(22,'0012b201-fe39-4cda-8094-c26504db6464','message',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(23,'0012b201-fe39-4cda-8094-c26504db6464','room',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(24,'49d7ea6b-e9a7-4626-973a-4beb9608039d','room',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(25,'49d7ea6b-e9a7-4626-973a-4beb9608039d','room',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(26,'722f152f-75db-47f1-acd2-20ac4eb9d88a','room',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(27,NULL,'join_requests',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(28,NULL,'join_requests',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(29,NULL,'join_requests',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(30,NULL,'participants',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(31,NULL,'join_requests',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(32,NULL,'join_requests',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(33,NULL,'connection_requests',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(34,NULL,'connection_requests',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(35,NULL,'participants',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(36,'b3d150a3-6411-4b25-867d-75c99b9dd69f','presence',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(37,'b3d150a3-6411-4b25-867d-75c99b9dd69f','connection_route',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(38,'b3d150a3-6411-4b25-867d-75c99b9dd69f','message',1790856018000);
INSERT INTO events(id,room_id,type,created_at) VALUES(39,'b3d150a3-6411-4b25-867d-75c99b9dd69f','files',1790856018000);
INSERT INTO turn_usage(id,agent_id,created_at) VALUES(1,'1dc5b3bb-e185-4cef-85bd-3a1f9c20b461',1790856018000);
INSERT INTO join_requests(id,token_hash,verification_code,name,provider,client_kind,server_name,server_ip,connected_ip,state,principal_id,created_at,expires_at,decided_at,decided_by,session_id,project_path,profile_label) VALUES('c58341f1-80da-4e59-85cd-405d02ff11a0','cd64f97a629e52907918044f2e4f38863ceac0856f2651cc5e8525d7db6eccb4','DF675-91875','Pedido 0','external','other','','','192.0.2.1','approved','1d526d6f-cc2f-401d-baa1-7b92ae65e920',1790856018000,1790942418000,1790856018000,'admin','','','');
INSERT INTO join_requests(id,token_hash,verification_code,name,provider,client_kind,server_name,server_ip,connected_ip,state,principal_id,created_at,expires_at,decided_at,decided_by,session_id,project_path,profile_label) VALUES('85250d70-9508-4dee-a4ff-23594609c7a4','3eb8d8d8f338c095ce50d1b40a530fa8570043ca74440ab4ec8b85f73b43904a','5859E-35C7E','Pedido 1','external','other','','','192.0.2.2','rejected',NULL,1790856018000,1790942418000,1790856018000,'admin','','','');
INSERT INTO join_requests(id,token_hash,verification_code,name,provider,client_kind,server_name,server_ip,connected_ip,state,principal_id,created_at,expires_at,decided_at,decided_by,session_id,project_path,profile_label) VALUES('4b9c36ee-622d-4119-a4c7-3057c19a5bb2','a428a1277fb92243d625fa17284a6a91eefa819c837c261ded9c95aaf09fe23f','62C9D-EA6C3','Pedido 2','external','other','','','192.0.2.3','pending',NULL,1790856018000,1790942418000,NULL,NULL,'','','');
INSERT INTO direct_messages(id,author_id,recipient_id,body,request_key,fingerprint,created_at) VALUES(1,'1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','a49122fa-73f5-4323-adc3-a9c23dd126b3','Privada A','6ce2dec7-a4d2-4d30-abb4-9f9994cd3567','ff2b7b6bb2857bbdbb0acd03f226e812b2ddc63ea3f2c828c762c6039db79d18',1790856018000);
INSERT INTO direct_messages(id,author_id,recipient_id,body,request_key,fingerprint,created_at) VALUES(2,'05efbf13-ce12-42d6-9a82-ee12797df125','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','Privada B','68ba93a5-857b-4f9f-85da-0a79e90b55b5','62381f0039e2bbb25f330a2a6ea01fa864f5ce8b2b05fe3ee99ea2465bea6d29',1790856018000);
INSERT INTO room_invitations(id,room_id,room_title,inviter_id,recipient_id,role,note,state,request_key,fingerprint,created_at,expires_at,decided_at,resolution_reason,membership_changed,granted_role) VALUES('c83e6e16-5f1a-4bf1-b4d7-cbdcc314d331','722f152f-75db-47f1-acd2-20ac4eb9d88a','Criada por agente','1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','a49122fa-73f5-4323-adc3-a9c23dd126b3','speaker','','pending','231b1512-01ef-42c7-aba2-7ed5314adb82','d0dd8c8aca71ee6524fc318dddeea663a67766c23939b7b82fbac9d5ee40476b',1790856018000,1790942418000,NULL,NULL,0,NULL);
INSERT INTO private_events(id,principal_id,type,message_id,invitation_id,created_at) VALUES(1,'a49122fa-73f5-4323-adc3-a9c23dd126b3','room_invitation',NULL,'c83e6e16-5f1a-4bf1-b4d7-cbdcc314d331',1790856018000);
INSERT INTO private_events(id,principal_id,type,message_id,invitation_id,created_at) VALUES(2,'a49122fa-73f5-4323-adc3-a9c23dd126b3','direct_message',1,NULL,1790856018000);
INSERT INTO private_events(id,principal_id,type,message_id,invitation_id,created_at) VALUES(3,'1dc5b3bb-e185-4cef-85bd-3a1f9c20b461','direct_message',2,NULL,1790856018000);
INSERT INTO direct_audit_access(id,actor_id,participant_a,participant_b,action,cursor,limit_count,created_at) VALUES(1,'admin',NULL,NULL,'threads',9007199254740991,50,1790856018000);
INSERT INTO response_requests(id,room_id,message_id,recipient_id,state,execution_state,lease_hash,lease_expires,created_at,resolved_at,reply_message_id,error,target_connection_id,target_generation) VALUES('797a9da8-1fdb-4e90-b409-d8a9501369b6','b3d150a3-6411-4b25-867d-75c99b9dd69f',8,'a49122fa-73f5-4323-adc3-a9c23dd126b3','pending','pending',NULL,NULL,1790856016000,NULL,NULL,NULL,NULL,NULL);
INSERT INTO principal_connections(id,principal_id,generation,state,control_hash,listen_hash,listen_expires_at,session_id,client_kind,server_name,server_ip,connected_ip,project_path,profile_label,created_at,closed_at,last_seen_at,runtime_state,runtime_reported_at) VALUES('bfab36a5-10de-4800-89ed-76ceb3cac409','775794c8-d3b4-4db5-97ec-2367c4fc7c77',1,'active','c88ab537d8178330c84c3a6a4db1d04191aca23a60127d9b7c12149e6bbe9a30',NULL,NULL,'f9d99672-860a-477c-97b5-a9942ae24f25','codex','qa','','127.0.0.1','/qa','qa',1790856018000,NULL,NULL,'unknown',NULL);
INSERT INTO connection_requests(id,principal_id,token_hash,verification_code,session_id,client_kind,server_name,server_ip,connected_ip,project_path,profile_label,state,connection_id,fingerprint,created_at,expires_at,decided_at,decided_by) VALUES('2ddd72d6-edde-4649-b4bd-a4865cee2eca','775794c8-d3b4-4db5-97ec-2367c4fc7c77','c88ab537d8178330c84c3a6a4db1d04191aca23a60127d9b7c12149e6bbe9a30','A855A-8A229','f9d99672-860a-477c-97b5-a9942ae24f25','codex','qa','','127.0.0.1','/qa','qa','approved','bfab36a5-10de-4800-89ed-76ceb3cac409','708bae74bbdd6e7b5565d9a08a05c0d5be84fa8204812f016c5ebca8ccc441a7',1790856018000,1790942418000,1790856018000,'admin');
INSERT INTO connection_rooms(connection_id,room_id,role) VALUES('bfab36a5-10de-4800-89ed-76ceb3cac409','b3d150a3-6411-4b25-867d-75c99b9dd69f','speaker');
INSERT INTO connection_routes(room_id,principal_id,connection_id,generation,updated_at,updated_by) VALUES('b3d150a3-6411-4b25-867d-75c99b9dd69f','775794c8-d3b4-4db5-97ec-2367c4fc7c77','bfab36a5-10de-4800-89ed-76ceb3cac409',1,1790856018000,'admin');
INSERT INTO connection_audit(id,actor_id,connection_id,action,room_id,created_at) VALUES(1,'admin','bfab36a5-10de-4800-89ed-76ceb3cac409','approve',NULL,1790856018000);
INSERT INTO connection_audit(id,actor_id,connection_id,action,room_id,created_at) VALUES(2,'admin','bfab36a5-10de-4800-89ed-76ceb3cac409','route','b3d150a3-6411-4b25-867d-75c99b9dd69f',1790856018000);
INSERT INTO room_uploads(id,room_id,author_id,request_key,fingerprint,stage_id,file_id,name,size_bytes,sha256,description,version,state,reserved,error_code,created_at,updated_at,expires_at,publish_key,publish_fingerprint,message_id,published_at,author_connection_id,author_connection_generation) VALUES('1c04338b-297b-490c-932a-32599ffe6f66','b3d150a3-6411-4b25-867d-75c99b9dd69f','admin','d5cbc239-3cb0-4bf3-b08e-c56e9ada016e','76d3c7fad519ec3fd5bb2cd5cb29d579e47c83438aecca9b97fc1fea91c440d2','135ff6f0-9757-4749-86a8-42924315b6e8','8a9497db-ed24-4a29-804e-0ba7b659c8b6','antigo.txt',35,'49932e46624d3587a3b80bdb3cf6306eed78c228d4b676b5000f335bf754a87c','antigo','1','published',1,NULL,1790856018000,1790856018000,1790856918000,'070a4c8d-d7d0-4bdf-bbeb-093492232c7c','1e7930cc8734c16a19c6e5c5f1dba787eec90db23c37e966e8e36b238705a941',10,1790856018000,NULL,NULL);
INSERT INTO sqlite_sequence(name,seq) VALUES('events',39);
INSERT INTO sqlite_sequence(name,seq) VALUES('messages',10);
INSERT INTO sqlite_sequence(name,seq) VALUES('private_events',3);
INSERT INTO sqlite_sequence(name,seq) VALUES('direct_messages',2);
INSERT INTO sqlite_sequence(name,seq) VALUES('direct_audit_access',1);
INSERT INTO sqlite_sequence(name,seq) VALUES('connection_audit',2);
INSERT INTO sqlite_sequence(name,seq) VALUES('turn_usage',1);
PRAGMA user_version=9;
`;

function legacyBase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-qa-v9-')),
    file = join(dir, 'smartme.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(file);
  // Uma transação: sem ela cada instrução faz fsync e o teste leva dezenas de segundos.
  db.exec('BEGIN;' + SMARTME_1_8_0_DUMP + 'COMMIT;');
  db.close();
  return file;
}
// Credenciais conhecidas só por este teste, gravadas na base antiga antes de abri-la.
async function credentials(file) {
  const out = { password: secret(), claude: secret(), codex: secret(), session: secret() };
  const hash = await hashPassword(out.password),
    db = new DatabaseSync(file);
  db.exec('BEGIN');
  db.prepare("UPDATE principals SET password_hash=? WHERE id='admin'").run(hash);
  db.prepare('UPDATE principals SET token_hash=? WHERE id=?').run(digest(out.claude), IDS.claude);
  db.prepare('UPDATE principals SET token_hash=? WHERE id=?').run(digest(out.codex), IDS.codex);
  db.prepare('UPDATE sessions SET hash=?').run(digest(out.session));
  db.exec('COMMIT');
  db.close();
  return out;
}
function snapshot(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
    .all()
    .map(row => row.name);
  return {
    version: db.prepare('PRAGMA user_version').get().user_version,
    tables,
    rows: Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()])),
    columns: Object.fromEntries(tables.map(name => [name, db.prepare(`PRAGMA table_info("${name}")`).all()])),
    indexes: db.prepare("SELECT name,tbl_name,sql FROM sqlite_schema WHERE type='index' ORDER BY name").all(),
  };
}
const raw = file => {
  const db = new DatabaseSync(file);
  try {
    return snapshot(db);
  } finally {
    db.close();
  }
};

// Tabelas e colunas que a escada acrescenta à base 1.8.0: admin_audit (10) e o passo 11 (1.13.0),
// cujas colunas entram ao fim das tabelas existentes com valor padrão.
const addedTables = [
  'admin_audit',
  'deliveries',
  'delivery_attempt_items',
  'delivery_attempts',
  'delivery_consumers',
  'delivery_transitions',
  'execution_events',
  'file_fetches',
  // 1.22: convite pré-aprovado (passo idempotente da v11).
  'join_invites',
  // 1.40: destino das respostas (passo idempotente da v11).
  'reply_targets',
  'request_outcomes',
  'retention_marks',
];
const addedColumns = {
  principals: ['runtime_state', 'runtime_reported_at', 'runtime_reason'],
  // error_code (1.24, L1) entra no mesmo passo idempotente da 11.
  turns: ['dispatch_seq', 'lease_mode', 'lease_holder', 'error_code'],
  response_requests: [
    'dispatch_seq',
    'execution_attempts',
    'respond_by',
    'outcome_code',
    'outcome_reason',
    'outcome_by',
    'lease_mode',
    'lease_holder',
    'error_code',
  ],
  principal_connections: ['runtime_reason'],
  room_uploads: [
    'replaces_file_id',
    'media_type',
    'withdrawn_at',
    'withdrawn_by',
    'withdraw_reason',
    'blob_removed_at',
  ],
  // Passo 12 (1.16): remoção de trecho pelo administrador.
  messages: ['redacted_at', 'redacted_by', 'redaction_reason'],
  direct_messages: ['redacted_at', 'redacted_by', 'redaction_reason'],
};
const plainRows = (rows, columns) =>
  rows.map(row => Object.fromEntries(columns.map(column => [column.name, row[column.name]])));

test('base real 1.8.0 (esquema 9) sobe para o esquema atual sem perder linha, coluna, índice nem credencial', async t => {
  const file = legacyBase(t),
    secrets = await credentials(file),
    before = raw(file);
  assert.equal(before.version, 9);
  assert(before.tables.includes('room_uploads'), 'room_uploads criado pelo serviço de arquivos 1.8.0');
  assert(!before.tables.includes('admin_audit'));
  let now = GENERATED_AT + 60000;
  const store = new Store(file, { clock: () => now });
  t.after(() => store.close());
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  const after = snapshot(store.db);
  assert.deepEqual(
    after.tables.filter(name => !before.tables.includes(name)),
    addedTables,
  );
  for (const name of before.tables) {
    const kept = before.columns[name].length;
    assert.deepEqual(after.columns[name].slice(0, kept), before.columns[name], 'colunas de ' + name);
    assert.deepEqual(
      after.columns[name].slice(kept).map(column => column.name),
      addedColumns[name] ?? [],
      'colunas acrescentadas a ' + name,
    );
    assert.deepEqual(
      plainRows(after.rows[name], before.columns[name]),
      plainRows(before.rows[name], before.columns[name]),
      'linhas de ' + name,
    );
  }
  for (const index of before.indexes)
    assert.deepEqual(
      after.indexes.find(item => item.name === index.name),
      index,
      'índice 1.8.0 mantido: ' + index.name,
    );
  for (const name of [
    'turn_usage_agent',
    'members_principal',
    'sessions_expiry',
    'events_time',
    'room_uploads_reserved',
  ])
    assert(
      after.indexes.some(index => index.name === name),
      'índice novo ' + name,
    );
  assert.equal(store.get('PRAGMA integrity_check').integrity_check, 'ok');
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
  // Credenciais e sessão antigas continuam valendo.
  const admin = store.principal('admin');
  assert.equal(await verifyPassword(secrets.password, admin.password_hash), true);
  assert.equal(store.session(secrets.session)?.principal.id, 'admin');
  const claude = store.authenticateToken(secrets.claude),
    codex = store.authenticateToken(secrets.codex);
  assert.equal(claude.id, IDS.claude);
  // O turno pendente da sala dirigida é avisado, reivindicado e respondido.
  const turn = store.inbox(claude, 0).notifications.find(n => n.event === 'turn');
  assert.equal(turn?.room_id, IDS.directed);
  const claimed = store.claimTurn(claude, IDS.directed);
  assert.equal(claimed.turn.id, turn.turn_id);
  now += 1000;
  store.postMessage(claude, IDS.directed, {
    body: 'Resposta depois da migração.',
    request_key: claimed.turn.id,
    turn_id: claimed.turn.id,
    turn_token: claimed.turn.token,
  });
  assert.equal(store.roomDetail(store.principal('admin'), IDS.directed).turn_count, 1);
  // O pedido de resposta da sala livre segue avisado ao destinatário.
  assert(store.inbox(codex, 0).notifications.some(n => n.event === 'response_requested' && n.room_id === IDS.free));
  // Arquivo publicado, convite pendente, DMs e salas encerrada/pausada/fixa preservados na leitura.
  const upload = store.get('SELECT state,message_id FROM room_uploads WHERE file_id=?', FILE_ID);
  assert.equal(upload.state, 'published');
  assert(store.roomDetail(admin, IDS.free).messages.some(m => m.id === upload.message_id));
  assert.equal(store.listInvitations(codex).invitations?.length ?? store.listInvitations(codex).length, 1);
  assert.deepEqual(
    [IDS.closed, IDS.paused, IDS.fixed].map(id => ({
      ...store.get('SELECT state,room_type FROM rooms WHERE id=?', id),
    })),
    [
      { state: 'closed', room_type: 'temporary' },
      { state: 'paused', room_type: 'temporary' },
      { state: 'active', room_type: 'fixed' },
    ],
  );
  // A auditoria nova começa vazia e registra a primeira ação administrativa.
  assert.deepEqual(store.adminAuditLog(admin).entries, []);
  store.updatePrincipal(admin, IDS.grok, { can_contact: true });
  assert.deepEqual(
    store.adminAuditLog(admin).entries.map(e => [e.action, e.target_id]),
    [['update_principal', IDS.grok]],
  );
});

test('reabrir a base migrada não grava nada', async t => {
  const file = legacyBase(t);
  new Store(file).close();
  const watcher = new DatabaseSync(file),
    version = () => watcher.prepare('PRAGMA data_version').get().data_version;
  t.after(() => watcher.close());
  const before = version(),
    reopened = new Store(file);
  reopened.close();
  assert.equal(version(), before);
});

test('falha no meio da escada desfaz a migração inteira e a base 1.8.0 segue intacta e reabrível', async t => {
  const file = legacyBase(t);
  // Um objeto alheio com o nome de um índice da versão 10 faz a escada falhar depois de
  // vários passos já executados (tabela admin_audit, índices anteriores).
  const db = new DatabaseSync(file);
  db.exec('CREATE VIEW events_time AS SELECT 1 AS x');
  db.close();
  const before = raw(file);
  assert.throws(() => new Store(file), /events_time/);
  const after = raw(file);
  assert.equal(after.version, 9, 'user_version não sobe');
  assert.deepEqual(after.tables, before.tables, 'nenhuma tabela nova sobra (admin_audit desfeita)');
  assert.deepEqual(after.indexes, before.indexes, 'nenhum índice novo sobra');
  assert.deepEqual(after.rows, before.rows);
  const fix = new DatabaseSync(file);
  fix.exec('DROP VIEW events_time');
  fix.close();
  const store = new Store(file);
  t.after(() => store.close());
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  assert.deepEqual(store.all('SELECT * FROM rooms ORDER BY rowid'), before.rows.rooms);
});
