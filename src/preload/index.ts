import { contextBridge, ipcRenderer } from 'electron'
import type { TixingApi } from '../shared/api'
import type { RoundSummary } from '../shared/types'

const api: TixingApi = {
  list: (filter, q, tag, archived) => ipcRenderer.invoke('db:list', filter, q, tag ?? null, archived === true),
  get: (id) => ipcRenderer.invoke('db:get', id),
  create: (input) => ipcRenderer.invoke('db:create', input),
  update: (id, input) => ipcRenderer.invoke('db:update', id, input),
  remove: (id) => ipcRenderer.invoke('db:remove', id),
  archive: (id, archived) => ipcRenderer.invoke('db:set-archived', id, archived),
  archiveByTag: (tag, archived) => ipcRenderer.invoke('db:archive-by-tag', tag, archived !== false),
  removeByTag: (tag) => ipcRenderer.invoke('db:remove-by-tag', tag),
  importFiles: (files) => ipcRenderer.invoke('db:import', files),
  importPreview: (kind, paths) => ipcRenderer.invoke('import:preview', kind, paths),
  importCommit: (previewId, indices) => ipcRenderer.invoke('import:commit', previewId, indices),
  llmKeyState: () => ipcRenderer.invoke('llm:key-state'),
  llmSetKey: (key) => ipcRenderer.invoke('llm:set-key', key),
  llmGenerate: (filePath) => ipcRenderer.invoke('llm:generate', filePath),
  llmAsk: (quizId, question) => ipcRenderer.invoke('llm:ask', quizId, question),
  llmGrade: (quizId, answer) => ipcRenderer.invoke('llm:grade', quizId, answer),
  assetSave: (bytes, ext) => ipcRenderer.invoke('asset:save', bytes, ext),
  resetLeech: (id) => ipcRenderer.invoke('db:reset-leech', id),
  tags: (archived) => ipcRenderer.invoke('db:tags', archived === true),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  status: () => ipcRenderer.invoke('app:status'),
  startQuizNow: () => ipcRenderer.invoke('quiz:start-now'),
  getBatch: () => ipcRenderer.invoke('quiz:get-batch'),
  rate: (id, rating) => ipcRenderer.invoke('quiz:rate', id, rating),
  done: () => ipcRenderer.invoke('quiz:done'),
  skip: (id) => ipcRenderer.invoke('quiz:skip', id),
  snooze: (id) => ipcRenderer.invoke('quiz:snooze', id),
  snoozeState: () => ipcRenderer.invoke('quiz:snooze-state'),
  prenudgeSkip: async () => {
    await ipcRenderer.invoke('prenudge:skip')
  },
  onRoundSummary: (cb) => {
    const listener = (_e: unknown, summary: RoundSummary): void => cb(summary)
    ipcRenderer.on('quiz:round-summary', listener)
    return () => {
      ipcRenderer.removeListener('quiz:round-summary', listener)
    }
  },
  backup: () => ipcRenderer.invoke('app:backup'),
  restore: () => ipcRenderer.invoke('app:restore'),
  quit: async () => {
    await ipcRenderer.invoke('app:quit')
  }
}

contextBridge.exposeInMainWorld('tixing', api)
