import { copyFile, mkdir, readdir } from 'node:fs/promises'

const source = new URL('../src/db/migrations/', import.meta.url)
const destination = new URL('../dist/db/migrations/', import.meta.url)
await mkdir(destination, { recursive: true })
const files = (await readdir(source)).filter((file) => file.endsWith('.sql'))
await Promise.all(files.map((file) => copyFile(new URL(file, source), new URL(file, destination))))
