import { EventEmitter } from 'node:events'

import { describe, expect, test, vi } from 'vitest'

import { McpError } from '../../src/core/errors.js'
import { ProjectConnection } from '../../src/protocol/project-connection.js'

class FakePeer extends EventEmitter {
  readonly call = vi.fn()
  readonly close = vi.fn()
}

const project = {
  _id: 'project',
  rootFolder: [
    {
      _id: 'root',
      name: 'rootFolder',
      docs: [{ _id: 'doc', name: 'main.tex' }],
      fileRefs: [],
      folders: [],
    },
  ],
  trackChangesState: { user: true },
}

describe('project connection', () => {
  test('fails at bootstrap when the server protocol version is unsupported', () => {
    expect(
      () =>
        new ProjectConnection({
          projectId: 'project',
          peer: new FakePeer(),
          join: {
            publicId: 'P.client',
            project,
            permissionsLevel: 'owner',
            protocolVersion: 3,
          },
          supportedProtocolVersions: [2],
          currentUserId: 'user',
        })
    ).toThrowError(expect.objectContaining({ code: 'PROTOCOL_UNSUPPORTED' }))
  })

  test('reports a timed-out read as retryable and stops offering the socket', async () => {
    const peer = new FakePeer()
    peer.call.mockRejectedValueOnce(
      new McpError('TIMEOUT', 'Socket acknowledgement timed out for joinDoc.', { details: { event: 'joinDoc' } })
    )
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: { publicId: 'P.client', project, permissionsLevel: 'owner', protocolVersion: 2 },
      supportedProtocolVersions: [2],
      currentUserId: 'user',
    })

    await expect(connection.withDocument('doc', async document => document)).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true,
      details: { event: 'joinDoc' },
    })
    expect(connection.closed).toBe(true)
  })

  test('joins and leaves one document session and decodes ShareJS lines', async () => {
    const peer = new FakePeer()
    peer.call
      .mockResolvedValueOnce([
        null,
        [Buffer.from('café', 'utf8').toString('latin1')],
        4,
        [],
        { comments: [], changes: [] },
        'sharejs-text-ot',
      ])
      .mockResolvedValueOnce([null])
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: {
        publicId: 'P.client',
        project,
        permissionsLevel: 'owner',
        protocolVersion: 2,
      },
      supportedProtocolVersions: [2],
      currentUserId: 'user',
    })

    const result = await connection.withDocument('doc', async document => document)

    expect(result).toMatchObject({
      docId: 'doc',
      protocol: 'sharejs',
      version: 4,
      content: 'café',
    })
    expect(connection.trackChangesActive).toBe(true)
    expect(peer.call).toHaveBeenNthCalledWith(
      1,
      'joinDoc',
      ['doc', { encodeRanges: true, supportsHistoryOT: true }],
      30_000
    )
    expect(peer.call).toHaveBeenNthCalledWith(2, 'leaveDoc', ['doc'], 30_000)
  })

  test('normalizes history-OT snapshots to visible content', async () => {
    const peer = new FakePeer()
    peer.call
      .mockResolvedValueOnce([
        null,
        {
          content: 'aOLDz',
          comments: [],
          trackedChanges: [
            {
              range: { pos: 1, length: 3 },
              tracking: { type: 'delete', userId: 'u', ts: 'now' },
            },
          ],
        },
        9,
        [],
        null,
        'history-ot',
      ])
      .mockResolvedValueOnce([null])
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: {
        publicId: 'P.client',
        project,
        permissionsLevel: 'owner',
        protocolVersion: 2,
      },
      supportedProtocolVersions: [2],
      currentUserId: 'user',
    })

    await expect(connection.withDocument('doc', async document => document.content)).resolves.toBe('az')
  })

  test('correlates an apply acknowledgement with the sender applied event', async () => {
    const peer = new FakePeer()
    peer.call.mockResolvedValueOnce([null])
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: {
        publicId: 'P.client',
        project,
        permissionsLevel: 'owner',
        protocolVersion: 2,
      },
      supportedProtocolVersions: [2],
      currentUserId: 'user',
      callTimeoutMs: 1_000,
    })
    const pending = connection.submitUpdate('doc', {
      doc: 'doc',
      v: 4,
      op: [{ p: 0, i: 'x' }],
    })

    peer.emit('otUpdateApplied', { doc: 'doc', v: 4 })

    await expect(pending).resolves.toBeUndefined()
  })

  test('reports itself closed once its socket disconnects', () => {
    const peer = new FakePeer()
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: {
        publicId: 'P.client',
        project,
        permissionsLevel: 'owner',
        protocolVersion: 2,
      },
      supportedProtocolVersions: [2],
    })

    expect(connection.closed).toBe(false)
    peer.emit('disconnect')
    expect(connection.closed).toBe(true)
  })

  test('reports a read cut off by a closed socket as a retryable failure', async () => {
    const peer = new FakePeer()
    peer.call.mockRejectedValueOnce(new McpError('OUTCOME_UNKNOWN', 'Overleaf socket disconnected.'))
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: { publicId: 'P.client', project, permissionsLevel: 'owner', protocolVersion: 2 },
      supportedProtocolVersions: [2],
    })

    await expect(connection.joinDocument('doc')).rejects.toMatchObject({
      code: 'REMOTE_ERROR',
      retryable: true,
      details: { event: 'joinDoc', reason: 'disconnected' },
    })
  })

  test('refuses an update on a closed socket before sending it', async () => {
    const peer = new FakePeer()
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: { publicId: 'P.client', project, permissionsLevel: 'owner', protocolVersion: 2 },
      supportedProtocolVersions: [2],
    })
    peer.emit('disconnect')

    await expect(connection.submitUpdate('doc', { doc: 'doc', v: 4, op: [{ p: 0, i: 'x' }] })).rejects.toMatchObject({
      code: 'REMOTE_ERROR',
      retryable: true,
      details: { reason: 'not_connected' },
    })
    expect(peer.call).not.toHaveBeenCalled()
  })

  test('reports an update whose socket failed after sending as of unknown outcome', async () => {
    const peer = new FakePeer()
    peer.call.mockRejectedValueOnce(new McpError('PROTOCOL_UNSUPPORTED', 'Invalid Socket.IO event packet.'))
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: { publicId: 'P.client', project, permissionsLevel: 'owner', protocolVersion: 2 },
      supportedProtocolVersions: [2],
    })

    await expect(connection.submitUpdate('doc', { doc: 'doc', v: 4, op: [{ p: 0, i: 'x' }] })).rejects.toMatchObject({
      code: 'OUTCOME_UNKNOWN',
    })
  })

  test('keeps a too-large refusal that arrives before the acknowledgement, without an unhandled rejection', async () => {
    const peer = new FakePeer()
    let failCall: ((error: unknown) => void) | undefined
    peer.call.mockImplementationOnce(
      async () =>
        await new Promise((_resolve, reject) => {
          failCall = reject
        })
    )
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const connection = new ProjectConnection({
        projectId: 'project',
        peer,
        join: { publicId: 'P.client', project, permissionsLevel: 'owner', protocolVersion: 2 },
        supportedProtocolVersions: [2],
      })
      const pending = connection.submitUpdate('doc', { doc: 'doc', v: 4, op: [{ p: 0, i: 'x' }] })

      peer.emit('otUpdateError', 'update is too large', { doc_id: 'doc' })
      await new Promise(resolve => setTimeout(resolve, 0))
      failCall?.(new McpError('OUTCOME_UNKNOWN', 'Overleaf socket disconnected.'))

      await expect(pending).rejects.toMatchObject({
        code: 'UPDATE_TOO_LARGE',
        details: { outcome: 'not_applied' },
      })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  test('fails at once with OUTCOME_UNKNOWN when the socket closes after the acknowledgement', async () => {
    const peer = new FakePeer()
    peer.call.mockResolvedValueOnce([null])
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: { publicId: 'P.client', project, permissionsLevel: 'owner', protocolVersion: 2 },
      supportedProtocolVersions: [2],
      applyTimeoutMs: 60_000,
    })
    const pending = connection.submitUpdate('doc', { doc: 'doc', v: 4, op: [{ p: 0, i: 'x' }] })
    await new Promise(resolve => setTimeout(resolve, 0))

    peer.emit('disconnect')

    await expect(pending).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  })

  test('keeps the cached project tree synchronized with collaborator events', () => {
    const peer = new FakePeer()
    const connection = new ProjectConnection({
      projectId: 'project',
      peer,
      join: {
        publicId: 'P.client',
        project,
        permissionsLevel: 'owner',
        protocolVersion: 2,
      },
      supportedProtocolVersions: [2],
    })

    peer.emit('reciveNewFolder', 'root', { _id: 'folder', name: 'chapters' })
    peer.emit('reciveNewDoc', 'folder', { _id: 'new-doc', name: 'draft.tex' })
    peer.emit('reciveEntityRename', 'new-doc', 'final.tex')
    expect(connection.getTree()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'new-doc', path: 'chapters/final.tex' })])
    )

    peer.emit('reciveEntityMove', 'new-doc', 'root')
    expect(connection.getTree()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'new-doc', path: 'final.tex' })])
    )

    peer.emit('removeEntity', 'new-doc')
    expect(connection.getTree()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'new-doc' })]))
  })
})
