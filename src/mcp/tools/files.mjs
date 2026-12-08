import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Anexos de sala. O despacho garante files (store.fileService) antes do handler. Publicar e ler
// texto são assíncronos e revalidam identidade e acesso ao arquivo depois do I/O.
const revalidated = (store, files, p) => out => {
  store.active(p);
  files.getFile(p, out.file.id);
  return out;
};
export default [
  {
    name: 'begin_file_upload',
    description: msg('mcp.tools.beginFileUpload'),
    input: inputs.beginFileUpload,
    read: false,
    idempotent: true,
    needsFiles: true,
    handle: ({ p, files }, a) => files.beginUpload(p, a),
  },
  {
    name: 'get_file_upload',
    description: msg('mcp.tools.getFileUpload'),
    input: inputs.getFileUpload,
    read: true,
    needsFiles: true,
    handle: ({ p, files }, a) => files.getUpload(p, a.upload_id),
  },
  {
    name: 'list_room_files',
    description: msg('mcp.tools.listRoomFiles'),
    input: inputs.listRoomFiles,
    read: true,
    needsFiles: true,
    handle: ({ p, files }, a) => {
      const { room_id: room, ...options } = a;
      return files.listFiles(p, room, options);
    },
  },
  {
    name: 'get_room_file',
    description: msg('mcp.tools.getRoomFile'),
    input: inputs.getRoomFile,
    read: true,
    needsFiles: true,
    handle: ({ p, files }, a) => files.getFile(p, a.file_id),
  },
  {
    name: 'publish_room_file',
    description: msg('mcp.tools.publishRoomFile'),
    input: inputs.publishRoomFile,
    read: false,
    idempotent: true,
    needsFiles: true,
    handle: ({ store, p, files }, a) => files.publish(p, a).then(revalidated(store, files, p)),
  },
  {
    name: 'read_file_text',
    description: msg('mcp.tools.readFileText'),
    input: inputs.readFileText,
    read: true,
    needsFiles: true,
    handle: ({ store, p, files }, a) => files.readText(p, a).then(revalidated(store, files, p)),
  },
];
