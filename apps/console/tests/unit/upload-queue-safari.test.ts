import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { join } from 'node:path'
import * as actualSdk from '@/lib/appwrite/sdk'
import * as actualDb from '../../src/lib/upload-queue/indexeddb.ts'
import type { UploadItem } from '../../src/lib/upload-queue/types'

/**
 * Safari breaks the upload queue in two ways (#16026):
 * - in a normal window, the File read back from IndexedDB uploads with an
 *   empty body, so the server rejects it with "Param fileId is not optional";
 * - in a private window, storing the File in IndexedDB throws.
 * Uploads picked in this session must use the original File either way.
 */

const consoleRoot = join(import.meta.dir, '../..')
const dbModulePath = join(consoleRoot, 'src/lib/upload-queue/indexeddb.ts')

// Copy the real modules now: the namespace imports are live and point at the mocks once set.
const realSdk = { ...actualSdk }
const realDb = { ...actualDb }

type SaveBehaviour = 'clone-to-empty-file' | 'throw-like-safari-private'

let saveBehaviour: SaveBehaviour = 'clone-to-empty-file'
const stored = new Map<string, UploadItem>()
const uploadedFiles: File[] = []

mock.module(dbModulePath, () => ({
  ...realDb,
  isUploadPersistenceAvailable: () => true,
  saveUploadItem: async (item: UploadItem) => {
    if (saveBehaviour === 'throw-like-safari-private') {
      throw new DOMException(
        'Error preparing Blob/File data to be stored in object store',
        'UnknownError',
      )
    }
    // Simulate Safari: the File read back from IndexedDB has lost its contents.
    const fileData =
      item.fileData instanceof File
        ? new File([], item.fileName, { type: item.fileType })
        : item.fileData
    stored.set(item.id, { ...item, fileData })
  },
  getUploadItem: async (id: string) => stored.get(id) ?? null,
  getUploadItems: async (status?: UploadItem['status']) =>
    [...stored.values()].filter((item) => !status || item.status === status),
  deleteUploadItem: async (id: string) => {
    stored.delete(id)
  },
  clearOldUploads: async () => {},
}))

mock.module('@/lib/appwrite/sdk', () => ({
  ...realSdk,
  sdk: {
    forProject: () => ({
      storage: {
        createFile: async ({ file }: { file: File }) => {
          uploadedFiles.push(file)
          if (file.size === 0) {
            throw new Error('Param "fileId" is not optional.')
          }
          return { $id: 'file' }
        },
      },
    }),
  },
}))

const { uploadManager } = await import(
  '../../src/lib/upload-queue/upload-manager'
)

afterAll(() => {
  mock.module(dbModulePath, () => realDb)
  mock.module('@/lib/appwrite/sdk', () => realSdk)
})

beforeEach(() => {
  stored.clear()
  uploadedFiles.length = 0
})

function pickedFile() {
  return new File(['png-bytes'], 'photo.png', { type: 'image/png' })
}

/** Queues the file and waits until the upload completes or fails. */
async function uploadAndWait(file: File): Promise<UploadItem['status']> {
  const id = await uploadManager.queueUpload('project', 'bucket', file)
  for (let attempt = 0; attempt < 100; attempt++) {
    const item = await uploadManager.getUploadStatus(id)
    if (item?.status === 'completed' || item?.status === 'failed') {
      return item.status
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Upload did not settle')
}

describe('upload queue in Safari', () => {
  test('uploads the picked file, not the empty copy read back from IndexedDB', async () => {
    saveBehaviour = 'clone-to-empty-file'
    const file = pickedFile()

    expect(await uploadAndWait(file)).toBe('completed')
    expect(uploadedFiles).toHaveLength(1)
    expect(uploadedFiles[0]).toBe(file)
  })

  test('still uploads when IndexedDB refuses to store the file', async () => {
    saveBehaviour = 'throw-like-safari-private'
    const file = pickedFile()

    expect(await uploadAndWait(file)).toBe('completed')
    expect(uploadedFiles).toEqual([file])
    expect(stored.size).toBe(0)
  })
})
