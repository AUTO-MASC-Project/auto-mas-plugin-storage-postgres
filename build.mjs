import { createRequire } from 'node:module'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('./', import.meta.url))
const dist = join(root, 'dist')
const compilerOptions = { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true, rewriteRelativeImportExtensions: true }

async function buildDirectory(source, output) {
  await mkdir(output, { recursive: true })
  for (const item of await readdir(source, { withFileTypes: true })) {
    const path = join(source, item.name)
    if (item.isDirectory()) await buildDirectory(path, join(output, item.name))
    else if (item.name.endsWith('.ts')) {
      const { outputText } = ts.transpileModule(await readFile(path, 'utf8'), { fileName: path, compilerOptions })
      await writeFile(join(output, item.name.replace(/\.ts$/u, '.js')), outputText)
    } else await cp(path, join(output, item.name))
  }
}

await rm(dist, { recursive: true, force: true })
await buildDirectory(join(root, 'src'), dist)
await cp(join(root, 'LICENSE'), join(dist, 'LICENSE'))

const readJson = async path => JSON.parse(await readFile(path, 'utf8'))

async function dependencyDirectory(name, from) {
  const lookup = createRequire(join(from, 'package.json'))
  try {
    return dirname(lookup.resolve(`${name}/package.json`))
  } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && error.code !== 'MODULE_NOT_FOUND') throw error
    const path = lookup.resolve(name)
    let directory = dirname(path)
    while (directory !== dirname(directory)) {
      try {
        if ((await readJson(join(directory, 'package.json'))).name === name) return directory
      } catch (cause) {
        if (cause.code !== 'ENOENT') throw cause
      }
      directory = dirname(directory)
    }
    throw new Error(`Cannot find the installed package directory for ${name}`)
  }
}

async function vendorDependency(name, from, modules, ancestors = new Set()) {
  const directory = await dependencyDirectory(name, from)
  if (ancestors.has(directory)) throw new Error(`Cyclic storage client dependency: ${name}`)
  const target = join(modules, ...name.split('/'))
  await cp(directory, target, { recursive: true, dereference: true,
    // Installed packages already contain their published files. Their own publish filters
    // must not hide dependencies we place inside the driver archive later.
    filter: source => source !== join(directory, 'node_modules') && !['.npmignore', '.gitignore'].includes(basename(source)) })
  const manifest = await readJson(join(directory, 'package.json'))
  const parents = new Set([...ancestors, directory])
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    await vendorDependency(dependency, directory, join(target, 'node_modules'), parents)
  }
  for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
    // A platform-specific optional package can be absent from the locked installation.
    const installed = await dependencyDirectory(dependency, directory).catch(error => {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    })
    if (installed) await vendorDependency(dependency, directory, join(target, 'node_modules'), parents)
  }
}

await vendorDependency('pg', root, join(dist, 'shared', 'vendor', 'node_modules'))
