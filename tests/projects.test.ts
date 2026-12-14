import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'test-projects')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

describe('Project management CRUD and safe paper preservation', () => {
  it('creates/updates projects, assigns papers, and preserves papers as unassigned when deleting a project', async () => {
    const db = new PaperLensDatabase(path.join(tmpDir, 'projects.db'))
    await db.init()

    const proj = db.saveProject({
      name: 'Diffusion 架构调研',
      description: 'DiT 与一致性模型对比',
      color: '#0ea5e9'
    })
    expect(db.listProjects()).toHaveLength(1)
    expect(proj.color).toBe('#0ea5e9')

    const updatedProj = db.saveProject({
      id: proj.id,
      name: 'Diffusion 精读项目',
      description: '更新后的简介',
      color: '#10b981'
    })
    expect(updatedProj.name).toBe('Diffusion 精读项目')
    expect(db.listProjects()).toHaveLength(1)

    const paper = db.createPaper({
      projectId: proj.id,
      title: 'Scalable Diffusion Models with Transformers',
      sourceType: 'arxiv',
      sourceId: '2212.09748',
      filePath: 'source.pdf'
    })
    expect(paper.projectId).toBe(proj.id)

    // Delete project must NOT delete the paper; paper moves to unassigned (projectId = null)
    db.deleteProject(proj.id)
    expect(db.listProjects()).toHaveLength(0)

    const survivingPaper = db.getPaper(paper.id)
    expect(survivingPaper).not.toBeNull()
    expect(survivingPaper?.projectId).toBeNull()

    db.close()
  })
})
