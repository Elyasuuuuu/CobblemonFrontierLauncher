/**
 * Passage au launcher Rust (0.4.5, dernière version Electron). Processus principal.
 *
 * La fiche `migration.json` (publiée par launcher/LauncherRust/publier.sh) dit où est le nouveau launcher. Tant qu'elle
 * n'est pas publiée, ou si elle dit `actif: false`, rien ne se passe : ce launcher continue comme la 0.4.4.
 *
 * - `preparer()` : télécharge le paquet du système (installeur Windows ou AppImage) et vérifie sa taille et son
 *   empreinte SHA-256. Rend la version, ou null.
 * - `basculer()` : appelée par le preload quand le launcher est au repos (même règle et même décompte que les mises à
 *   jour) :
 *   - Windows : installe le nouveau launcher en silence (installeur NSIS, pour l'utilisateur, sans droits
 *     administrateur), puis le lance avec `--migration-electron <désinstalleur> --pid <pid>` et se ferme. C'est lui qui
 *     attend notre fermeture, nous désinstalle en silence et garde ses raccourcis (même nom pour TEST) ;
 *   - Linux : remplace l'AppImage sur place par celle du nouveau launcher et la lance.
 *
 * Le dossier du jeu et le config.json (comptes, mémoire, Java, mods) sont les mêmes : rien à copier, rien à
 * retélécharger.
 */
const { app } = require('electron')
const { execFile, spawn } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { MIGRATION_RUST } = require('./ipcconstants')

let pret = null // { fiche, fichier } une fois le paquet téléchargé et vérifié

function plateforme() {
    if (!app.isPackaged) return null
    if (process.platform === 'win32') return 'windows'
    if (process.platform === 'linux' && process.env.APPIMAGE) return 'linux'
    return null
}

async function lireFiche() {
    const r = await fetch(`${MIGRATION_RUST}?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
    if (r.status === 404) return null
    if (!r.ok) throw new Error(`fiche de migration : HTTP ${r.status}`)
    return r.json()
}

exports.preparer = async function preparer() {
    if (pret != null) return pret.fiche.version
    const p = plateforme()
    if (p == null) return null
    const fiche = await lireFiche()
    if (fiche == null || fiche.actif !== true || fiche[p] == null) return null
    const paquet = fiche[p]
    const r = await fetch(paquet.url, { signal: AbortSignal.timeout(10 * 60 * 1000) })
    if (!r.ok) throw new Error(`nouveau launcher : HTTP ${r.status}`)
    const octets = Buffer.from(await r.arrayBuffer())
    if (octets.length !== paquet.taille) throw new Error(`nouveau launcher : ${octets.length} octets au lieu de ${paquet.taille}`)
    const empreinte = crypto.createHash('sha256').update(octets).digest('hex')
    if (empreinte !== paquet.sha256) throw new Error('nouveau launcher : empreinte incorrecte')
    const dossier = path.join(app.getPath('temp'), 'cobblemon-frontier-migration')
    fs.mkdirSync(dossier, { recursive: true })
    const fichier = path.join(dossier, path.basename(new URL(paquet.url).pathname))
    fs.writeFileSync(fichier, octets)
    pret = { fiche, fichier }
    return fiche.version
}

function attendre(programme, args) {
    return new Promise((resolve, reject) => {
        const p = spawn(programme, args, { windowsHide: true, stdio: 'ignore' })
        p.on('error', reject)
        p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(programme)} : code ${code}`))))
    })
}

/** Dossier d'installation lu dans le registre (l'installeur NSIS de Tauri l'y écrit), sinon l'emplacement par défaut. */
function dossierInstalle(w) {
    return new Promise((resolve) => {
        const cle = `HKCU\\Software\\${w.editeur}\\${w.produit}`
        execFile('reg', ['query', cle, '/ve'], { windowsHide: true }, (err, sortie) => {
            const m = !err && /REG_SZ\s+(.+)$/m.exec(sortie ?? '')
            resolve(m ? m[1].trim() : path.join(process.env.LOCALAPPDATA ?? '', w.produit))
        })
    })
}

function lancerDetache(programme, args) {
    const p = spawn(programme, args, { detached: true, stdio: 'ignore', windowsHide: false })
    p.unref()
}

exports.basculer = async function basculer() {
    if (pret == null) throw new Error('nouveau launcher pas prêt')
    const { autoUpdater } = require('electron-updater')
    // Une mise à jour Electron téléchargée ne doit pas s'installer à la fermeture, par-dessus le passage.
    autoUpdater.autoInstallOnAppQuit = false

    if (process.platform === 'win32') {
        const w = pret.fiche.windows
        await attendre(pret.fichier, ['/S'])
        const exe = path.join(await dossierInstalle(w), w.exe)
        if (!fs.existsSync(exe)) throw new Error(`nouveau launcher introuvable après l'installation : ${exe}`)
        const ici = path.dirname(process.execPath)
        const desinstalleur = fs.readdirSync(ici).find((f) => /^Uninstall .*\.exe$/i.test(f))
        const args = desinstalleur ? ['--migration-electron', path.join(ici, desinstalleur), '--pid', String(process.pid)] : []
        lancerDetache(exe, args)
    } else {
        const cible = process.env.APPIMAGE
        const temporaire = `${cible}.nouveau`
        fs.copyFileSync(pret.fichier, temporaire)
        fs.chmodSync(temporaire, 0o755)
        fs.renameSync(temporaire, cible)
        lancerDetache(cible, [])
    }
    setTimeout(() => app.quit(), 300)
}
