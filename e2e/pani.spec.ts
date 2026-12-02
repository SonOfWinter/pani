import { createServer } from 'node:http'
import { expect, test, type Locator, type Page } from '@playwright/test'

async function waitForSheet(popup: Locator) {
  await popup.locator('.pani-sheet').evaluate((panel) =>
    Promise.allSettled(panel.getAnimations().map((animation) => animation.finished)),
  )
}

async function addItem(page: Page, name: string, quantity = '', category?: string) {
  await page.getByRole('button', { name: 'Ajouter un article' }).click()
  const form = page.getByRole('dialog', { name: 'Ajouter un article' })
  await waitForSheet(form)
  await form.getByLabel('Nom', { exact: true }).fill(name)
  await form.getByLabel('Quantité (facultatif)').fill(quantity)
  const rayon = form.getByRole('combobox', { name: 'Rayon' })
  await expect(rayon.getByRole('option', { name: 'Sans rayon' })).toHaveCount(1)
  if (category) await rayon.selectOption({ label: category })
  await form.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(form).toBeHidden()
}

async function swipeIntoShopping(page: Page, name: string) {
  const item = page.getByRole('button', { name: `Actions pour ${name}` })
  await item.hover()
  const box = await item.boundingBox()
  if (!box) throw new Error('Article introuvable.')
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 70, y, { steps: 12 })
  await page.mouse.up()
}

async function waitForOfflineShell(page: Page) {
  await expect.poll(() => page.evaluate(async () =>
    Boolean((await navigator.serviceWorker.getRegistration())?.active),
  )).toBe(true)
  if (!await page.evaluate(() => Boolean(navigator.serviceWorker.controller))) await page.reload()
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
}

test('applique une mise à jour PWA depuis un petit écran et retrouve sa liste hors ligne', async ({ page, context, baseURL }) => {
  let version = 1
  // Serve two versions of the production worker on an isolated origin.
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(baseURL ?? 'http://127.0.0.1:4173')
      url.pathname = request.url ?? '/'
      const upstream = await fetch(url)
      const type = upstream.headers.get('content-type')
      if (type) response.setHeader('content-type', type)
      response.statusCode = upstream.status
      if (url.pathname === '/sw.js') {
        response.setHeader('cache-control', 'no-store')
        response.end(`${await upstream.text()}\n// Test update ${version}\n`)
      } else {
        response.end(Buffer.from(await upstream.arrayBuffer()))
      }
    } catch {
      response.writeHead(502).end()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Serveur de test indisponible.')
    await page.setViewportSize({ width: 320, height: 568 })
    await page.goto(`http://127.0.0.1:${address.port}/`)
    await waitForOfflineShell(page)
    for (const name of ['Riz', 'Pâtes', 'Carottes', 'Oranges', 'Pommes', 'Farine', 'Lentilles', 'Avoine']) {
      await addItem(page, name)
    }
    await page.getByRole('button', { name: 'Actions pour Riz' }).press('Alt+ArrowRight')
    await expect(page.getByRole('button', { name: 'Actions pour Riz' })).toHaveAccessibleDescription('Dans Courses')
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))

    version = 2
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.update().then(() => undefined))
    const notice = page.getByRole('complementary', { name: 'Mise à jour' })
    const update = notice.getByRole('button', { name: 'Mettre à jour' })
    await expect(update).toBeInViewport({ ratio: 1 })
    const later = notice.getByRole('button', { name: 'Plus tard' })
    await expect(later).toBeInViewport({ ratio: 1 })
    await later.press('Enter')
    await expect(notice).toBeHidden()
    await page.reload()
    await expect(update).toBeInViewport({ ratio: 1 })

    for (const name of ['Rayons', 'Courses']) {
      const tab = page.getByRole('button', { name, exact: true })
      await tab.click()
      await expect(tab).toHaveAttribute('aria-pressed', 'true')
      await expect(update).toBeInViewport({ ratio: 1 })
    }
    await Promise.all([page.waitForEvent('load'), update.click()])
    await expect(notice).toBeHidden()
    await expect(page.getByRole('checkbox', { name: 'Riz' })).toBeVisible()

    await context.setOffline(true)
    await page.reload()
    await expect(page.getByRole('checkbox', { name: 'Riz' })).toBeVisible()
    await page.getByRole('button', { name: 'Liste', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Actions pour Avoine' })).toBeVisible()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('ajoute un article aux courses au clavier et le retrouve après une relance hors ligne', async ({ page, context }) => {
  await page.goto('/')
  await addItem(page, 'Avoine')
  const item = page.getByRole('button', { name: 'Actions pour Avoine' })
  await expect(item).not.toHaveAccessibleDescription('Dans Courses')
  await item.press('Enter')
  const add = page.getByRole('button', { name: 'Ajouter Avoine aux courses' })
  await expect(add).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByText('Avoine ajouté aux courses.', { exact: true })).toBeVisible()
  await expect(item).toHaveAccessibleDescription('Dans Courses')
  await expect(item.locator('svg').first()).toBeVisible()
  await waitForOfflineShell(page)

  await context.setOffline(true)
  await page.reload()
  await expect(item).toHaveAccessibleDescription('Dans Courses')
  await page.getByRole('button', { name: 'Courses', exact: true }).press('Enter')
  await expect(page.getByRole('checkbox', { name: 'Avoine' })).toBeVisible()
})

test('saisit la quantité directement dans Liste et Courses hors ligne', async ({ page, context }) => {
  await page.goto('/')
  await addItem(page, 'Riz', '200 g')
  await swipeIntoShopping(page, 'Riz')
  await expect(page.getByRole('button', { name: 'Actions pour Riz' })).toHaveAccessibleDescription('Dans Courses')
  await waitForOfflineShell(page)
  await context.setOffline(true)

  const stepper = page.getByRole('group', { name: 'Quantité de Riz' })
  const quantity = stepper.getByRole('textbox', { name: 'Saisir la quantité de Riz' })
  const output = stepper.locator('output')
  await quantity.tap()
  await expect(quantity).toBeFocused()
  await expect(quantity).toHaveValue('200')
  expect(await quantity.evaluate((input: HTMLInputElement) =>
    input.selectionStart === input.selectionEnd,
  )).toBe(true)
  await quantity.fill('300')
  await quantity.press('Enter')
  await expect(output).toHaveText('300 g')

  await page.getByRole('button', { name: 'Courses', exact: true }).click()
  await expect(output).toHaveText('200 g')
  await quantity.fill('450,5')
  await quantity.press('Tab')
  await expect(output).toHaveText('450,5 g')
  await quantity.fill('0')
  await quantity.press('Enter')
  await expect(output).toHaveText('450,5 g')
  await quantity.fill('900')
  await quantity.press('Escape')
  await quantity.press('Tab')
  await expect(output).toHaveText('450,5 g')

  await page.reload()
  await expect(output).toHaveText('450,5 g')
  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await expect(output).toHaveText('300 g')
})

test('cocher au toucher garde le défilement dans Courses et préserve le parcours clavier', async ({ page }) => {
  await page.goto('/')
  await addItem(page, 'Riz')
  const item = page.getByRole('button', { name: 'Actions pour Riz' })
  await item.press('Alt+ArrowRight')
  await expect(item).toHaveAccessibleDescription('Dans Courses')
  await page.getByRole('button', { name: 'Courses', exact: true }).click()

  const checkbox = page.getByRole('checkbox', { name: 'Riz' })
  await checkbox.focus()
  const scrollBefore = await page.evaluate(() => window.scrollY)
  await checkbox.tap()
  const checked = page.locator('#checked-items')
  await expect(checked).toHaveText('Articles pris (1)')
  await expect(checked).not.toBeFocused()
  expect(await page.evaluate(() => window.scrollY)).toBeLessThanOrEqual(scrollBefore)

  await page.getByRole('button', { name: 'Annuler la dernière action' }).press('Enter')
  await expect(checkbox).not.toBeChecked()
  await checkbox.press('Space')
  await expect(checked).toBeFocused()
})

test('prépare les achats puis termine ses courses après une relance hors ligne', async ({ page, context }) => {
  await page.goto('/')
  await addItem(page, 'Tomates', '500 g')
  await addItem(page, 'Riz')
  await page.getByRole('searchbox').fill('toma')
  await expect(page.getByText('Tomates', { exact: true })).toBeVisible()
  await expect(page.getByText('Riz', { exact: true })).toBeHidden()
  await page.getByRole('searchbox').fill('')
  await page.getByRole('button', { name: 'Courses', exact: true }).click()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await swipeIntoShopping(page, 'Tomates')
  await expect(page.getByText('Tomates ajouté aux courses.', { exact: true })).toBeVisible()
  await swipeIntoShopping(page, 'Tomates')
  await expect(page.getByText('Tomates est déjà dans les courses.', { exact: true })).toBeVisible()
  await swipeIntoShopping(page, 'Riz')
  await page.getByRole('button', { name: 'Courses', exact: true }).click()
  await expect(page.getByRole('checkbox')).toHaveCount(2)
  await page.getByRole('button', { name: 'Augmenter la quantité de Tomates' }).click()
  await expect(page.getByRole('group', { name: 'Quantité de Tomates' }).locator('output')).toHaveText('501 g')
  await page.getByRole('checkbox', { name: /Tomates/ }).click()
  await expect(page.getByText('1 article à acheter', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Annuler la dernière action', exact: true }).click()
  await expect(page.getByText('2 articles à acheter', { exact: true })).toBeVisible()
  await page.getByRole('checkbox', { name: /Tomates/ }).click()
  await expect(page.getByText('1 article à acheter', { exact: true })).toBeVisible()
  await waitForOfflineShell(page)

  await context.setOffline(true)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Courses', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('1 article à acheter', { exact: true })).toBeVisible()
  await page.getByRole('checkbox', { name: 'Riz' }).click()
  await expect(page.getByText('Courses terminées.')).toBeVisible()
  await page.getByText('Articles pris (2)', { exact: true }).click()
  await page.getByRole('checkbox', { name: /Tomates/ }).click()

  await expect(page.getByText('Articles pris (1)', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Retirer les articles pris' }).click()
  const removeChecked = page.getByRole('alertdialog', { name: 'Retirer les articles pris de la liste ?' })
  await removeChecked.getByRole('button', { name: 'Annuler' }).click()
  await expect(page.getByRole('checkbox', { name: 'Riz' })).toBeChecked()
  await page.getByRole('button', { name: 'Retirer les articles pris' }).click()
  await removeChecked.getByRole('button', { name: 'Retirer les articles pris' }).click()
  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Actions pour Tomates' })).toHaveAccessibleDescription('Dans Courses')
  await expect(page.getByRole('button', { name: 'Actions pour Riz' })).not.toHaveAccessibleDescription('Dans Courses')
  await expect(page.getByText('Tomates', { exact: true })).toBeVisible()
  await expect(page.getByText('500 g', { exact: true })).toBeVisible()
  await expect(page.getByText('Riz', { exact: true })).toBeVisible()
  await swipeIntoShopping(page, 'Riz')
  await expect(page.getByText('Riz ajouté aux courses.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Courses', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Riz' }).click()
  await expect(page.getByText('Articles pris (1)', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Vider les courses' }).click()
  await page.getByRole('alertdialog', { name: 'Vider toute la liste de courses ?' })
    .getByRole('button', { name: 'Vider les courses' }).click()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByText('Articles pris (1)', { exact: true })).toBeHidden()
  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await expect(page.getByText('Riz', { exact: true })).toBeVisible()
  await expect(page.getByText('Tomates', { exact: true })).toBeVisible()
})

test('restaure un export chiffré dans une installation vierge', async ({ page, browser }, testInfo) => {
  const phrase = 'phrase réservée au test de restauration'
  await page.goto('/')
  await addItem(page, 'Pommes', '6')
  await swipeIntoShopping(page, 'Pommes')
  await page.getByRole('button', { name: 'Sauvegardes', exact: true }).click()
  await page.getByLabel('Phrase de récupération', { exact: true }).fill(phrase)
  await page.getByLabel('Confirmer la phrase pour exporter').fill(phrase)
  const received = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Exporter', exact: true }).click()
  const backup = testInfo.outputPath('backup.pani')
  await (await received).saveAs(backup)

  const newPage = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true })
  try {
    await newPage.goto(page.url())
    await expect(newPage.getByText('Votre liste est vide.')).toBeVisible()
    await newPage.getByRole('button', { name: 'Sauvegardes', exact: true }).click()
    const openPreview = newPage.getByRole('button', { name: 'Ouvrir l’aperçu', exact: true })
    const restorePhrase = newPage.getByLabel('Phrase de récupération du fichier', { exact: true })
    await expect(openPreview).toBeEnabled()
    await openPreview.click()
    await expect(newPage.getByRole('alert')).toContainText('Choisissez un fichier de sauvegarde.')
    const panel = newPage.getByRole('dialog', { name: 'Sauvegardes' })
    const selectFile = panel.getByRole('button', { name: 'Choisir un fichier', exact: true })
    const cancelledPicker = newPage.waitForEvent('filechooser')
    await selectFile.click()
    await cancelledPicker
    await panel.locator('input[type="file"]').dispatchEvent('cancel', { bubbles: true })
    await expect(panel).not.toHaveAttribute('data-closing', 'true')
    await expect(panel).toBeVisible()
    await expect(panel.getByText('Aucun fichier de sauvegarde sélectionné.')).toBeVisible()

    const picker = newPage.waitForEvent('filechooser')
    await selectFile.click()
    await (await picker).setFiles(backup)
    await expect(panel.getByText('backup.pani', { exact: true })).toBeVisible()
    await openPreview.click()
    await expect(newPage.getByRole('alert')).toContainText('Saisissez la phrase utilisée')
    await restorePhrase.fill('phrase incorrecte')
    await openPreview.click()
    await expect(newPage.getByRole('alert')).toContainText('Phrase incorrecte')
    await expect(newPage.getByRole('alert')).toBeInViewport()
    await expect(newPage.getByRole('button', { name: 'Confirmer le remplacement' })).toBeHidden()
    await restorePhrase.fill(phrase)
    await openPreview.click()
    const preview = newPage.getByRole('region', { name: 'Aperçu à restaurer' })
    await expect(preview).toContainText('1 article')
    await expect(preview.getByRole('button', { name: 'Confirmer le remplacement' })).toBeInViewport()
    await newPage.getByRole('button', { name: 'Confirmer le remplacement' }).click()
    await expect(newPage.getByText('Sauvegarde restaurée.')).toBeInViewport()
    await newPage.getByRole('button', { name: 'Fermer', exact: true }).click()
    await expect(newPage.getByText('Pommes', { exact: true })).toBeVisible()
    await newPage.getByRole('button', { name: 'Courses', exact: true }).click()
    await expect(newPage.getByRole('checkbox', { name: 'Pommes' })).toBeVisible()
  } finally {
    await newPage.close()
  }
})


test('ajuste la quantité, révèle les actions et dépose dans une catégorie vide', async ({ page }) => {
  await page.goto('/')
  await addItem(page, 'Pommes')
  await page.getByRole('button', { name: 'Augmenter la quantité de Pommes' }).click()
  const stepper = page.getByRole('group', { name: 'Quantité de Pommes' })
  await expect(stepper.locator('output')).toHaveText('2')
  await page.getByRole('button', { name: 'Diminuer la quantité de Pommes' }).click()
  await expect(stepper.locator('output')).toHaveText('1')

  const name = page.getByText('Pommes', { exact: true })
  const itemBox = await name.boundingBox()
  if (!itemBox) throw new Error('Article introuvable.')
  const itemX = itemBox.x + itemBox.width / 2
  const itemY = itemBox.y + itemBox.height / 2
  await page.mouse.move(itemX, itemY)
  await page.mouse.down()
  await page.mouse.move(itemX - 70, itemY, { steps: 12 })
  await page.mouse.up()
  const action = page.getByRole('button', { name: 'Modifier Pommes' })
  await expect(action).toBeVisible()
  const swipeRow = page.locator('.swipe-row').filter({ has: action })
  await expect(swipeRow.locator('.swipe-content')).toHaveCSS('border-top-left-radius', /^(?!0px$)/)
  await expect(swipeRow.locator('.swipe-menu')).toHaveCSS('border-top-right-radius', /^(?!0px$)/)
  await expect(page.getByRole('button', { name: 'Actions pour Pommes' })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('button', { name: 'Monter Pommes' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Descendre Pommes' })).toHaveCount(0)
  const actionBox = await action.boundingBox()
  if (!actionBox) throw new Error('Action introuvable.')
  await page.mouse.move(actionBox.x + actionBox.width / 2, actionBox.y + actionBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(actionBox.x + actionBox.width / 2 + 65, actionBox.y + actionBox.height / 2, { steps: 12 })
  await page.mouse.up()
  await expect(page.getByRole('button', { name: 'Actions pour Pommes' })).toHaveAttribute('aria-expanded', 'false')
  await expect(action).toBeHidden()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: 'Rayons', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Nom', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Ajouter un rayon' }).click()
  const popup = page.getByRole('dialog', { name: 'Ajouter un rayon' })
  await waitForSheet(popup)
  await popup.getByRole('textbox', { name: 'Nom', exact: true }).fill('Fruits')
  await popup.getByLabel('Couleur', { exact: true }).fill('#008877')
  await popup.getByLabel('Emoji', { exact: true }).fill('🍇')
  await popup.getByRole('button', { name: 'Enregistrer', exact: true }).click()
  await expect(popup).toBeHidden()
  const edit = page.getByRole('button', { name: 'Modifier Fruits' })
  await edit.click()
  const editPopup = page.getByRole('dialog', { name: 'Modifier la catégorie' })
  await expect(editPopup.getByLabel('Couleur', { exact: true })).toHaveValue('#008877')
  await waitForSheet(editPopup)
  await editPopup.getByRole('button', { name: 'Supprimer la catégorie' }).click()
  const confirmation = page.getByRole('alertdialog', { name: 'Supprimer cette catégorie ?' })
  await confirmation.getByRole('button', { name: 'Annuler' }).click()
  await expect(editPopup).toBeVisible()
  await editPopup.getByRole('button', { name: 'Annuler' }).click()
  await expect(editPopup).toBeHidden()
  const categoryHandle = page.getByRole('button', { name: 'Déplacer Fruits' })
  const categoryBox = await categoryHandle.boundingBox()
  if (!categoryBox) throw new Error('Poignée de catégorie introuvable.')
  await page.mouse.move(categoryBox.x + categoryBox.width / 2, categoryBox.y + categoryBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(categoryBox.x + categoryBox.width / 2, categoryBox.y + categoryBox.height / 2 + 24, { steps: 6 })
  await expect(edit.locator('..')).toHaveCSS('background-color', 'rgb(0, 136, 119)')
  await expect(edit.locator('..')).toHaveCSS('opacity', '1')
  await expect(page.locator('.drag-preview')).toHaveCount(0)
  await page.mouse.up()
  const listTab = page.getByRole('button', { name: 'Liste', exact: true })
  // dnd-kit blocks the release click briefly after a pointer drag.
  await expect(async () => {
    await listTab.click()
    await expect(listTab).toHaveAttribute('aria-pressed', 'true', { timeout: 250 })
  }).toPass({ timeout: 3000 })
  const category = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Fruits', exact: true }) })
  await expect(category.getByText('Aucun article')).toBeVisible()
  await expect(category.getByRole('heading')).toHaveCSS('background-color', 'rgb(0, 136, 119)')

  await expect(page.locator('.screen-transition')).toHaveCSS('transform', 'none')
  const handle = page.getByRole('button', { name: 'Déplacer Pommes' })
  const source = await handle.boundingBox()
  const target = await category.getByText('Aucun article').boundingBox()
  if (!source || !target) throw new Error('Cible de dépôt introuvable.')
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
  await page.mouse.down()
  const startX = source.x + source.width / 2
  const startY = source.y + source.height / 2
  await page.mouse.move(startX, startY - 8, { steps: 4 })
  const preview = page.locator('.drag-preview')
  const rail = await preview.boundingBox()
  if (!rail) throw new Error('Aperçu introuvable.')
  const edge = (page.viewportSize()?.width ?? 390) - 4
  await page.mouse.move(edge, target.y + target.height / 2, { steps: 16 })
  const moved = await preview.boundingBox()
  expect(moved?.x).toBeCloseTo(rail.x, 0)
  expect(moved?.y).not.toBeCloseTo(rail.y, 0)
  await expect(category).toHaveClass(/\bis-over\b/)
  await page.mouse.up()
  await expect(category.getByText('Pommes', { exact: true })).toBeVisible()
  await expect(category.getByText('🍇', { exact: true })).toBeVisible()
  await expect(page.getByText('Pommes déplacé.', { exact: true })).toBeVisible()
  await page.reload()
  await expect(category.getByText('Pommes', { exact: true })).toBeVisible()
  await swipeIntoShopping(page, 'Pommes')
  await page.getByRole('button', { name: 'Courses', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Fruits', exact: true })).toHaveCSS('background-color', 'rgb(0, 136, 119)')
})

test('une catégorie reste dans sa colonne pendant un déplacement latéral', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Rayons', exact: true }).click()

  for (const name of ['Fruits', 'Pain', 'Boissons']) {
    await page.getByRole('button', { name: 'Ajouter un rayon' }).click()
    const popup = page.getByRole('dialog', { name: 'Ajouter un rayon' })
    await waitForSheet(popup)
    await popup.getByRole('textbox', { name: 'Nom', exact: true }).fill(name)
    await popup.getByRole('button', { name: 'Enregistrer', exact: true }).click()
    await expect(popup).toBeHidden()
  }

  const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Modifier Pain' }) })
  const followingRow = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Modifier Boissons' }) })
  const handle = await row.getByRole('button', { name: 'Déplacer Pain' }).boundingBox()
  const initial = await row.boundingBox()
  const following = await followingRow.boundingBox()
  if (!handle || !initial || !following) throw new Error('Rayons introuvables.')

  const x = handle.x + handle.width / 2
  const y = handle.y + handle.height / 2
  const right = (page.viewportSize()?.width ?? 390) - 5
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (const side of [right, 5, right]) {
    await page.mouse.move(side, y, { steps: 10 })
    await expect.poll(async () => {
      const box = await row.boundingBox()
      return box ? Math.round(Math.abs(box.x - initial.x)) : null
    }).toBe(0)
    await expect.poll(async () => {
      const box = await followingRow.boundingBox()
      return box ? Math.round(Math.abs(box.y - following.y)) : null
    }).toBe(0)
  }

  await page.mouse.move(right, following.y + following.height / 2, { steps: 10 })
  await expect.poll(async () => {
    const box = await followingRow.boundingBox()
    return Boolean(box && box.y < following.y - 1)
  }).toBe(true)
  await page.mouse.up()
  await expect(page.getByRole('listitem')).toHaveText([/Fruits/, /Boissons/, /Pain/])
  const undo = page.getByRole('button', { name: 'Annuler la dernière action' })
  await expect(undo).toBeEnabled()
  // The pointer sensor suppresses release clicks for 50 ms after the drop.
  await undo.click({ delay: 75 })
  await expect(page.getByRole('main').getByRole('listitem')).toHaveText([/Fruits/, /Pain/, /Boissons/])
})


test('les panneaux se ferment en touchant le fond et les actions affichent leur confirmation', async ({ page }) => {
  await page.goto('/')
  const add = page.getByRole('button', { name: 'Ajouter un article' })
  const outside = { x: 5, y: 5 }
  await add.focus()
  const startsFromBottom = page.evaluate(() => new Promise<boolean>((resolve) => {
    const observer = new MutationObserver(() => {
      const panel = document.querySelector('.pani-sheet[data-opening]')
      if (!panel) return
      observer.disconnect()
      const animation = panel.getAnimations()[0]?.effect
      resolve(animation instanceof KeyframeEffect &&
        String(animation.getKeyframes()[0]?.transform).includes('100%'))
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true })
  }))
  await add.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Ajouter un article' })).toBeVisible()
  await expect(startsFromBottom).resolves.toBe(true)
  await expect(page.locator('body')).toHaveCSS('position', 'fixed')
  await page.touchscreen.tap(outside.x, outside.y)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('body')).not.toHaveCSS('position', 'fixed')
  await expect(add).toBeFocused()

  await page.setViewportSize({ width: 320, height: 640 })
  await page.getByRole('button', { name: 'Sauvegardes', exact: true }).click()
  const backup = page.getByRole('dialog', { name: 'Sauvegardes' })
  await expect(backup).toBeVisible()
  await waitForSheet(backup)
  expect(await backup.locator('.pani-sheet').evaluate((panel) => panel.scrollWidth)).toBe(
    await backup.locator('.pani-sheet').evaluate((panel) => panel.clientWidth),
  )
  await page.touchscreen.tap(outside.x, outside.y)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: 'Rayons', exact: true }).click()
  await page.getByRole('button', { name: 'Ajouter un rayon' }).click()
  await expect(page.getByRole('dialog', { name: 'Ajouter un rayon' })).toBeVisible()
  await page.touchscreen.tap(outside.x, outside.y)
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await addItem(page, 'Riz')
  await expect(page.getByText('Article ajouté.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Actions pour Riz' }).click()
  await page.getByRole('button', { name: 'Modifier Riz' }).click()
  const editor = page.getByRole('dialog', { name: 'Modifier l’article' })
  await editor.getByLabel('Nom', { exact: true }).fill('Riz basmati')
  await editor.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(editor).toHaveCount(0)
  await expect(page.getByText('Article modifié.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Actions pour Riz basmati' }).click()
  await page.getByRole('button', { name: 'Supprimer Riz basmati' }).click()
  const deletion = page.getByRole('alertdialog', { name: 'Supprimer « Riz basmati » ?' })
  await expect(deletion.getByRole('button', { name: 'Annuler' })).toBeFocused()
  await deletion.getByRole('button', { name: 'Supprimer', exact: true }).click()
  await expect(page.getByText('Riz basmati supprimé.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Actions pour Riz basmati' })).toHaveCount(0)
})

test('annule cinq actions par écran et retire un ajout modifié dans Courses hors ligne', async ({ page, context }) => {
  await page.goto('/')
  const undo = page.getByRole('button', { name: 'Annuler la dernière action' })
  const list = page.getByRole('button', { name: 'Liste', exact: true })
  const shopping = page.getByRole('button', { name: 'Courses', exact: true })
  await waitForOfflineShell(page)
  for (const name of ['Avoine', 'Riz', 'Pâtes', 'Pommes', 'Poires', 'Farine']) {
    await addItem(page, name)
  }
  await context.setOffline(true)
  const avoine = page.getByRole('button', { name: 'Actions pour Avoine' })
  await avoine.press('Alt+ArrowRight')
  await expect(avoine).toHaveAccessibleDescription('Dans Courses')

  await shopping.click()
  await expect(undo).toBeDisabled()
  await page.getByRole('button', { name: 'Augmenter la quantité de Avoine' }).click()
  await page.getByRole('checkbox', { name: 'Avoine' }).click()
  await page.getByText('Articles pris (1)').click()
  await page.getByRole('button', { name: 'Tout décocher' }).click()
  await expect(page.getByRole('checkbox', { name: 'Avoine' })).not.toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Avoine' })).toBeFocused()
  await undo.press('Enter')
  await expect(page.getByText('Articles pris (1)')).toBeVisible()

  await list.click()
  await expect(avoine).toBeVisible()
  await expect(undo).toBeEnabled()
  await undo.press('Enter')
  await expect(avoine).not.toHaveAccessibleDescription('Dans Courses')
  for (const name of ['Farine', 'Poires', 'Pommes', 'Pâtes']) {
    await expect(undo).toBeEnabled()
    await undo.press('Enter')
    await expect(page.getByRole('button', { name: `Actions pour ${name}` })).toHaveCount(0)
  }
  await expect(undo).toBeDisabled()
  await expect(avoine).toBeVisible()
  await expect(page.getByRole('button', { name: 'Actions pour Riz' })).toBeVisible()
  await shopping.click()
  await expect(page.getByText('Aucun article à acheter.')).toBeVisible()
  await expect(undo).toBeEnabled()
  await undo.press('Enter')
  await expect(page.getByText('Cette action ne peut plus être annulée.')).toBeVisible()
  await expect(page.getByText('Aucun article à acheter.')).toBeVisible()
  await list.click()
  await addItem(page, 'Lentilles')
  await expect(undo).toBeEnabled()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Actions pour Lentilles' })).toBeVisible()
  await expect(undo).toBeDisabled()
})

test('affiche les notifications au-dessus de la navigation sur un petit écran', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/')
  const name = 'Biscuits au chocolat noir et aux noisettes entières'
  await addItem(page, name)
  await page.getByRole('button', { name: `Actions pour ${name}` }).click()
  await page.getByRole('button', { name: `Supprimer ${name}` }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Supprimer', exact: true }).click()
  const toast = page.getByText(`${name} supprimé.`, { exact: true })
  await expect(toast).toBeVisible()

  const navigation = page.getByRole('navigation', { name: 'Navigation principale' })
  for (const mode of ['Liste', 'Courses', 'Rayons']) {
    const tab = navigation.getByRole('button', { name: mode, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => {
      const bounds = await toast.boundingBox()
      const nav = await navigation.boundingBox()
      const header = await page.getByRole('button', { name: 'Sauvegardes' }).boundingBox()
      return Boolean(bounds && nav && header && bounds.y > header.y + header.height &&
        bounds.y + bounds.height < nav.y)
    }).toBe(true)
  }
})

test('garde le bandeau compact et les commandes visibles pendant le défilement', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/')
  await expect(page.getByRole('searchbox')).toBeVisible()
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('pani')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const transaction = db.transaction(['categories', 'items'], 'readwrite')
      const now = new Date().toISOString()
      for (let index = 0; index < 16; index++) {
        const categoryId = crypto.randomUUID()
        transaction.objectStore('categories').add({
          id: categoryId, name: `Rayon ${index}`, normalizedName: `rayon ${index}`, position: index,
          color: 'green', icon: 'basket', createdAt: now, updatedAt: now,
        })
        transaction.objectStore('items').add({
          id: crypto.randomUUID(), name: `Article ${index}`, quantity: '1', position: 0, categoryId,
          shopping: { quantity: '1', checkedAt: null }, createdAt: now, updatedAt: now,
        })
      }
      transaction.oncomplete = () => { db.close(); resolve() }
      transaction.onabort = () => { db.close(); reject(transaction.error) }
    }
  }))
  await page.reload()

  const header = page.getByRole('heading', { level: 1 }).locator('../..')
  const search = page.getByRole('searchbox')
  for (const mode of ['Liste', 'Courses', 'Rayons']) {
    if (mode === 'Courses') await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.getByRole('button', { name: mode, exact: true }).click()
    await expect(header.getByRole('heading', { name: mode, level: 1 })).toBeVisible()
    const marker = mode === 'Liste' ? search
      : mode === 'Courses' ? page.getByRole('checkbox', { name: 'Article 0' })
        : page.getByRole('button', { name: 'Ajouter un rayon' })
    await expect(marker).toBeVisible()
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(header).toHaveCSS('height', '88px')
    const initialY = (await marker.boundingBox())?.y
    if (initialY === undefined) throw new Error('Contrôle introuvable.')
    await page.evaluate(() => window.scrollTo(0, 140))
    await expect(header).toHaveCSS('height', '56px')
    await expect(header.getByRole('button', { name: 'Sauvegardes' })).toBeInViewport({ ratio: 1 })
    await expect(header.getByRole('button', { name: 'Annuler la dernière action' })).toBeInViewport({ ratio: 1 })
    if (mode === 'Courses') {
      await expect(header.getByRole('button', { name: 'Vider les courses' })).toBeInViewport({ ratio: 1 })
      expect(await header.getByRole('button').evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute('aria-label')))).toEqual([
        'Vider les courses', 'Annuler la dernière action', 'Sauvegardes',
      ])
      await expect(header).toHaveCSS('transition-duration', '0s')
    }
    expect((await marker.boundingBox())?.y).toBeCloseTo(initialY - 140, 0)
    if (mode === 'Liste') {
      await search.evaluate((control) => control.focus({ preventScroll: true }))
      await expect.poll(async () => {
        const banner = await header.boundingBox()
        const field = await search.boundingBox()
        return Boolean(banner && field && field.y >= banner.y + banner.height)
      }).toBe(true)
    }
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(header).toHaveCSS('height', '88px')
  }
})

test('plie un rayon, compte ses résultats et accepte un dépôt sur son bandeau fermé', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/')
  await addItem(page, 'Pommes', '500 g')
  await addItem(page, 'Poires')
  const uncategorized = page.getByRole('button', { name: 'Sans catégorie', exact: true })
  await expect(uncategorized).toHaveAccessibleDescription('2 articles')
  await expect(uncategorized).toHaveCSS('height', '24px')
  await expect(uncategorized.getByText('2 art.')).toBeVisible()
  await expect(uncategorized.locator('..')).toHaveCSS('background-color', 'rgb(189, 23, 72)')
  await uncategorized.press('Enter')
  await expect(uncategorized).toBeFocused()
  await expect(uncategorized).toHaveAttribute('aria-expanded', 'false')
  await expect(uncategorized.getByText('2 art.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Actions pour Pommes' })).toBeHidden()

  const search = page.getByRole('searchbox')
  await search.fill('pommes')
  await expect(uncategorized).toHaveAttribute('aria-expanded', 'true')
  await expect(uncategorized).toBeDisabled()
  await expect(uncategorized.getByText('1 art.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Actions pour Pommes' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Actions pour Poires' })).toBeHidden()
  await search.press('Escape')
  await expect(uncategorized).toBeEnabled()
  await expect(uncategorized.getByText('2 art.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Actions pour Poires' })).toBeVisible()

  await uncategorized.tap()
  await expect(uncategorized).toHaveAttribute('aria-expanded', 'false')
  await page.getByRole('button', { name: 'Rayons', exact: true }).click()
  await page.getByRole('button', { name: 'Ajouter un rayon' }).click()
  const form = page.getByRole('dialog', { name: 'Ajouter un rayon' })
  await waitForSheet(form)
  const categoryName = 'Fruits'.repeat(12)
  await form.getByLabel('Nom', { exact: true }).fill(categoryName)
  await form.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(form).toBeHidden()
  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await expect(uncategorized).toHaveAttribute('aria-expanded', 'true')

  const fruits = page.getByRole('button', { name: categoryName, exact: true })
  await expect(fruits.getByText(/art\./)).toHaveCount(0)
  await fruits.tap()
  await expect(fruits).toHaveAttribute('aria-expanded', 'false')
  const from = await page.getByRole('button', { name: 'Déplacer Pommes' }).boundingBox()
  const to = await fruits.boundingBox()
  if (!from || !to) throw new Error('Source ou destination introuvable.')
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 16 })
  await expect(fruits.locator('xpath=ancestor::section[1]')).toHaveClass(/\bis-over\b/)
  await page.mouse.up()
  await expect(fruits.getByText('1 art.')).toBeVisible()
  expect(await fruits.evaluate((button) => button.scrollWidth)).toBe(
    await fruits.evaluate((button) => button.clientWidth),
  )
  await expect(fruits).toHaveAttribute('aria-expanded', 'false')
  await expect(uncategorized.getByText('1 art.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Actions pour Pommes' })).toBeHidden()
  await expect(page.getByText('Pommes déplacé.', { exact: true })).toBeVisible()
  await page.reload()
  await expect(fruits).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('button', { name: 'Actions pour Pommes' })).toBeVisible()
})

test('anime les rayons de Courses et compte seulement les articles à acheter', async ({ page }) => {
  await page.goto('/')
  for (const name of ['Pommes', 'Poires']) {
    await addItem(page, name)
    await page.getByRole('button', { name: `Actions pour ${name}` }).press('Alt+ArrowRight')
    await expect(page.getByText(`${name} ajouté aux courses.`)).toBeVisible()
  }
  await page.getByRole('button', { name: 'Courses', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Courses', level: 1 })).toBeVisible()
  const category = page.getByRole('button', { name: 'Sans catégorie', exact: true })
  await expect(category).toHaveCSS('height', '24px')
  await expect(category).toHaveAccessibleDescription('2 articles')
  const panelId = await category.getAttribute('aria-controls')
  const panel = page.locator(`[id="${panelId}"]`)
  await expect(panel).toHaveCSS('transition-property', 'grid-template-rows')
  await expect(panel).toHaveCSS('transition-duration', '0.18s')
  await category.press('Enter')
  await expect(category).toHaveAttribute('aria-expanded', 'false')
  await expect(panel).toHaveCSS('height', '0px')
  await expect(page.getByRole('checkbox', { name: 'Pommes' })).toBeHidden()
  await expect(category).toHaveAccessibleDescription('2 articles')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(panel).toHaveCSS('transition-duration', '0s')
  await category.tap()
  await page.getByRole('checkbox', { name: 'Pommes' }).click()
  await expect(category).toHaveAccessibleDescription('1 article')
  await expect(page.getByText('Articles pris (1)')).toBeVisible()
})

async function holdOrderWrite(page: Page, table: 'items' | 'categories') {
  await page.evaluate((tableName) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('pani')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const transaction = db.transaction(tableName, 'readwrite')
      const store = transaction.objectStore(tableName)
      const keepAlive = () => {
        const request = store.get('playwright-lock')
        request.onsuccess = () => {
          if (!document.documentElement.hasAttribute('data-release-idb')) keepAlive()
        }
      }
      transaction.oncomplete = () => db.close()
      // Acquire the transaction before allowing the test to start the drag.
      const first = store.get('playwright-lock')
      first.onerror = () => reject(first.error)
      first.onsuccess = () => { keepAlive(); resolve() }
    }
  }), table)
  return () => page.evaluate(() => document.documentElement.setAttribute('data-release-idb', ''))
}

for (const mode of ['Liste', 'Rayons'] as const) {
  test(`stabilise le dépôt dans ${mode} pendant une écriture IndexedDB`, async ({ page }) => {
    await page.goto('/')
    const names = ['Pommes', 'Poires', 'Riz']
    if (mode === 'Liste') {
      for (const name of names) await addItem(page, name)
    } else {
      await page.getByRole('button', { name: mode, exact: true }).click()
      for (const name of names) {
        await page.getByRole('button', { name: 'Ajouter un rayon' }).click()
        const form = page.getByRole('dialog', { name: 'Ajouter un rayon' })
        await waitForSheet(form)
        await form.getByLabel('Nom', { exact: true }).fill(name)
        await form.getByRole('button', { name: 'Enregistrer' }).click()
        await expect(form).toBeHidden()
      }
    }

    const rows = page.getByRole('main').getByRole('listitem')
    const row = (name: string) => rows.filter({ has: page.getByRole('button', {
      name: mode === 'Liste' ? `Actions pour ${name}` : `Modifier ${name}`,
    }) })
    const handle = row('Pommes').getByRole('button', { name: 'Déplacer Pommes' })
    const source = await handle.boundingBox()
    const target = await row('Riz').boundingBox()
    const sourceId = await row('Pommes').getAttribute('id')
    if (!source || !target || !sourceId) throw new Error('Source ou destination introuvable.')

    const release = await holdOrderWrite(page, mode === 'Liste' ? 'items' : 'categories')
    try {
      await page.evaluate((id) => {
        const sourceRow = document.getElementById(id)
        if (!sourceRow) throw new Error('Ligne source introuvable.')
        const initialY = sourceRow.getBoundingClientRect().y
        document.addEventListener('pointerup', () => {
          const frames: number[] = []
          function sample() {
            const row = document.getElementById(id)
            const y = row?.getBoundingClientRect().y
            frames.push(y === undefined ? 0 : Math.abs(y - initialY))
            if (frames.length < 8) requestAnimationFrame(sample)
            else document.documentElement.dataset.dropFrames = JSON.stringify(frames)
          }
          requestAnimationFrame(sample)
        }, { capture: true, once: true })
      }, sourceId)
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
      await page.mouse.down()
      await page.mouse.move(target.x + target.width / 2, target.y + target.height * 0.4, { steps: 12 })
      // Riz moves up only once it has become the active destination.
      await expect.poll(async () => {
        const hovered = await row('Riz').boundingBox()
        return Boolean(hovered && hovered.y < target.y - 1)
      }).toBe(true)
      await page.mouse.up()
      await expect(rows).toHaveText([/Poires/, /Riz/, /Pommes/], { timeout: 1000 })
      const root = page.locator('html')
      await expect(root).toHaveAttribute('data-drop-frames', /\[/)
      const frames = JSON.parse(await root.getAttribute('data-drop-frames') ?? '[]') as number[]
      expect(frames).toHaveLength(8)
      expect(Math.min(...frames)).toBeGreaterThan(1)
      await expect.poll(async () => {
        const placed = await row('Pommes').boundingBox()
        const preceding = await row('Riz').boundingBox()
        return Boolean(placed && preceding && placed.y >= preceding.y + preceding.height - 1)
      }).toBe(true)
    } finally {
      await release()
    }

    const confirmation = mode === 'Liste' ? 'Pommes déplacé.' : 'Pommes déplacée.'
    await expect(page.getByText(confirmation, { exact: true })).toBeVisible()
    await page.reload()
    await expect(rows).toHaveText([/Poires/, /Riz/, /Pommes/])
    await handle.press('Space')
    await handle.press('ArrowUp')
    await handle.press('Escape')
    await expect(rows).toHaveText([/Poires/, /Riz/, /Pommes/])
  })
}

test('écarte les lignes du rayon de destination avant le dépôt', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Rayons', exact: true }).click()
  await page.getByRole('button', { name: 'Ajouter un rayon' }).click()
  const form = page.getByRole('dialog', { name: 'Ajouter un rayon' })
  await waitForSheet(form)
  await form.getByLabel('Nom', { exact: true }).fill('Fruits')
  await form.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(form).toBeHidden()
  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await addItem(page, 'Poires', '', 'Fruits')
  await addItem(page, 'Oranges', '', 'Fruits')
  await addItem(page, 'Pommes')

  const fruits = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Fruits', exact: true }) })
  const uncategorized = page.locator('section').filter({ has: page.getByRole('heading', {
    name: 'Sans catégorie', exact: true,
  }) })
  const rows = fruits.getByRole('listitem')
  const first = fruits.getByRole('button', { name: 'Actions pour Poires' }).locator('../..')
  const second = fruits.getByRole('button', { name: 'Actions pour Oranges' }).locator('../..')
  const handle = page.getByRole('button', { name: 'Déplacer Pommes' })
  await handle.hover()
  const source = await handle.boundingBox()
  const dragged = await handle.locator('../..').boundingBox()
  const target = await first.boundingBox()
  const following = await second.boundingBox()
  if (!source || !dragged || !target || !following) throw new Error('Ligne introuvable.')

  async function hoverDestination() {
    if (!source || !target) throw new Error('Ligne introuvable.')
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
    await page.mouse.down()
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 16 })
  }

  await hoverDestination()
  await expect(uncategorized.getByRole('list')).toHaveCSS('height', '0px')
  const sourceRow = handle.locator('../..')
  await expect(sourceRow.locator('.row-content')).toHaveCSS('clip-path', 'inset(50%)')
  await expect(sourceRow.locator('.swipe-menu')).toHaveCSS('visibility', 'hidden')
  await expect(first.locator('.swipe-menu')).toHaveCSS('visibility', 'hidden')
  await expect(page.locator('.drag-preview')).toHaveCSS('opacity', '1')
  const firstOffset = async () => Math.round((await first.boundingBox())!.y - target.y)
  const secondOffset = async () => Math.round((await second.boundingBox())!.y - following.y)
  await expect.poll(async () => {
    const offset = await firstOffset()
    return offset >= Math.round(dragged.height) && offset === await secondOffset()
  }).toBe(true)
  await expect(rows).toHaveText([/Poires/, /Oranges/])
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(firstOffset).toBe(0)
  await expect(uncategorized.getByRole('list')).not.toHaveCSS('height', '0px')
  await handle.locator('..').getByRole('button', { name: 'Actions pour Pommes' }).press('Enter')
  await expect(page.getByRole('button', { name: 'Modifier Pommes' })).toBeVisible()
  await page.getByRole('button', { name: 'Modifier Pommes' }).press('Escape')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await hoverDestination()
  await expect(first).toHaveCSS('transition-duration', '0s')
  await expect.poll(firstOffset).toBeGreaterThanOrEqual(Math.round(dragged.height))
  await page.mouse.up()
  await expect(rows).toHaveText([/Pommes/, /Poires/, /Oranges/])
  const movedRow = rows.filter({ has: page.getByRole('button', { name: 'Actions pour Pommes' }) })
  expect(await movedRow.evaluate((row) =>
    row.getAnimations().some((animation) => animation.effect?.getTiming().duration === 220),
  )).toBe(false)
  await expect(page.getByText('Pommes déplacé.', { exact: true })).toBeVisible()
  const undo = page.getByRole('button', { name: 'Annuler la dernière action' })
  await expect(undo).toBeEnabled()
  // The pointer sensor suppresses release clicks for 50 ms after the drop.
  await undo.click({ delay: 75 })
  await expect(rows).toHaveText([/Poires/, /Oranges/])
  await expect(uncategorized.getByRole('button', { name: 'Actions pour Pommes' })).toBeVisible()
  await page.reload()
  await expect(rows).toHaveText([/Poires/, /Oranges/])
  await expect(uncategorized.getByRole('button', { name: 'Actions pour Pommes' })).toBeVisible()

  const reverseHandle = await fruits.getByRole('button', { name: 'Déplacer Poires' }).boundingBox()
  const reverseRow = await fruits.getByRole('listitem').first().boundingBox()
  const sourceList = await fruits.getByRole('list').boundingBox()
  const reverseTarget = await uncategorized.getByRole('listitem').first().boundingBox()
  if (!reverseHandle || !reverseRow || !sourceList || !reverseTarget) throw new Error('Ligne introuvable.')
  await page.mouse.move(reverseHandle.x + reverseHandle.width / 2, reverseHandle.y + reverseHandle.height / 2)
  await page.mouse.down()
  await page.mouse.move(reverseTarget.x + reverseTarget.width / 2, reverseTarget.y + reverseTarget.height / 2, { steps: 16 })
  await expect.poll(async () => Math.round((await fruits.getByRole('list').boundingBox())?.height ?? 0))
    .toBe(Math.round(sourceList.height - reverseRow.height))
  const targetAfterCompaction = await uncategorized.getByRole('button', { name: 'Sans catégorie', exact: true }).boundingBox()
  if (!targetAfterCompaction) throw new Error('Rayon introuvable.')
  await page.mouse.move(targetAfterCompaction.x + targetAfterCompaction.width / 2, targetAfterCompaction.y + targetAfterCompaction.height / 2)
  await expect(uncategorized).toHaveClass(/\bis-over\b/)
  await page.mouse.up()
  await expect(uncategorized.getByRole('button', { name: 'Actions pour Poires' })).toBeVisible()
})

test('joue la gerbe de particules sur les ajouts successifs et respecte les mouvements réduits', async ({ page }) => {
  await page.goto('/')
  for (const name of ['Poires', 'Pommes', 'Riz']) await addItem(page, name)
  const item = (name: string) => page.getByRole('button', { name: `Actions pour ${name}` })
  await item('Poires').press('Alt+ArrowRight')
  await item('Pommes').press('Alt+ArrowRight')
  for (const name of ['Poires', 'Pommes']) {
    await expect(item(name)).toHaveAccessibleDescription('Dans Courses')
    await expect(item(name).locator('.shopping-impact')).toHaveAttribute('data-effect', 'particules')
    await expect(item(name).locator('.shopping-flight')).toHaveCount(1)
    await expect(item(name).getByRole('status')).toHaveText(`${name} ajouté aux courses.`)
  }
  await expect(page.locator('.pani-toaster').getByText(/ajouté aux courses/)).toHaveCount(0)

  await page.reload()
  await expect(item('Poires').locator('.shopping-flight')).toHaveCount(0)
  await item('Poires').press('Alt+ArrowRight')
  const duplicateStatus = item('Poires').getByRole('status')
  await expect(duplicateStatus).toHaveText('Poires est déjà dans les courses.')
  await expect(duplicateStatus).toHaveClass('sr-only')
  await expect(item('Poires').locator('.shopping-flight')).toHaveCount(0)
  await expect(item('Poires').locator('.shopping-impact')).toHaveAttribute('data-effect', 'particules')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await item('Riz').press('Alt+ArrowRight')
  await expect(item('Riz')).toHaveAccessibleDescription('Dans Courses')
  await expect(item('Riz').locator('.shopping-impact')).not.toHaveAttribute('data-effect', /./)
  await item('Riz').press('Alt+ArrowRight')
  await expect(item('Riz').getByRole('status')).toHaveText('Riz est déjà dans les courses.')
  await expect(item('Riz').locator('.shopping-impact')).not.toHaveAttribute('data-effect', /./)
})

test('anime les quantités, l’annulation et la dernière coche', async ({ page }) => {
  await page.addInitScript(() => {
    const animate = Element.prototype.animate
    Element.prototype.animate = function (keyframes, options) {
      const motion = document.documentElement.dataset
      if (this.matches('.quantity-stepper output') && Array.isArray(keyframes)) {
        motion.quantityMotion = String(keyframes[0]?.transform)
      }
      if (this.matches('.undo-sparks .completion-spark')) motion.undoMotion = 'particules'
      if (this.matches('.shopping-check-effect') && Array.isArray(keyframes)) {
        motion.checkMotion = String(keyframes.at(-1)?.strokeDashoffset)
        motion.checkColor = getComputedStyle(this).backgroundColor
      }
      if (this.matches('.screen-header p, .screen-header p .shopping-count')) motion.shoppingCounter = this.textContent ?? ''
      if (this.matches('#checked-items, #checked-items .shopping-count')) motion.checkedCounter = this.textContent ?? ''
      if (this.matches('.shopping-complete')) motion.completedMotion = 'true'
      if (this.matches('section.list-group') && Array.isArray(keyframes) && keyframes.at(-1)?.height === '0px') {
        motion.categoryFold = 'true'
      }
      if (this.matches('.shopping-row') && Array.isArray(keyframes) && keyframes[0]?.clipPath) {
        motion.returnMotion = 'true'
      }
      return animate.call(this, keyframes, options)
    }
  })
  await page.goto('/')
  await addItem(page, 'Poires')
  const root = page.locator('html')
  await page.getByRole('button', { name: 'Augmenter la quantité de Poires' }).click()
  await expect(root).toHaveAttribute('data-quantity-motion', 'translateY(8px)')
  await page.getByRole('button', { name: 'Diminuer la quantité de Poires' }).click()
  await expect(root).toHaveAttribute('data-quantity-motion', 'translateY(-8px)')

  const article = page.getByRole('button', { name: 'Actions pour Poires' })
  await article.press('Alt+ArrowRight')
  await expect(article).toHaveAccessibleDescription('Dans Courses')
  await page.getByRole('button', { name: 'Annuler la dernière action' }).press('Enter')
  await expect(article).not.toHaveAccessibleDescription('Dans Courses')
  await expect(root).toHaveAttribute('data-undo-motion', 'particules')

  await article.press('Alt+ArrowRight')
  await expect(article).toHaveAccessibleDescription('Dans Courses')
  await page.getByRole('button', { name: 'Courses', exact: true }).click()
  const checkbox = page.getByRole('checkbox', { name: 'Poires' })
  await checkbox.click()
  await expect(page.getByText('Courses terminées.', { exact: true })).toBeVisible()
  await expect(root).toHaveAttribute('data-check-motion', '0')
  await expect(root).toHaveAttribute('data-check-color', 'rgb(189, 23, 72)')
  await expect(root).toHaveAttribute('data-shopping-counter', '0')
  await expect(root).toHaveAttribute('data-checked-counter', '1')
  await expect(root).toHaveAttribute('data-completed-motion', 'true')
  await expect(root).toHaveAttribute('data-category-fold', 'true')
  await page.getByText('Articles pris (1)', { exact: true }).click()
  await checkbox.click()
  await expect(checkbox).not.toBeChecked()
  await expect(root).toHaveAttribute('data-check-motion', '24')
  await expect(root).toHaveAttribute('data-check-color', 'rgb(189, 23, 72)')
  await expect(root).toHaveAttribute('data-return-motion', 'true')
})

test('anime les écritures des articles et rayons et le passage entre les vues', async ({ page }) => {
  await page.addInitScript(() => {
    const animate = Element.prototype.animate
    Element.prototype.animate = function (keyframes, options) {
      const motion = document.documentElement.dataset
      if (this.matches('.row-content') && Array.isArray(keyframes) && keyframes[0]?.boxShadow) {
        const row = this.closest('li')
        motion.savedRow = row?.id ?? ''
      }
      if (this.matches('.sortable-row') && Array.isArray(keyframes) && keyframes.at(-1)?.height === '0px') {
        motion.removedRow = this.id
      }
      if (this.matches('.category-count')) motion.uncategorizedMotion = this.textContent ?? ''
      if (this.matches('.screen-header h1') && Array.isArray(keyframes)) {
        motion.titleMotion = String(keyframes[0]?.transform)
      }
      if (this.matches('.screen-transition') && Array.isArray(keyframes)) {
        motion.contentMotion = String(keyframes[0]?.transform)
      }
      return animate.call(this, keyframes, options)
    }
  })
  await page.goto('/')
  const root = page.locator('html')
  await page.getByRole('button', { name: 'Rayons', exact: true }).click()
  await page.getByRole('button', { name: 'Ajouter un rayon' }).click()
  const create = page.getByRole('dialog', { name: 'Ajouter un rayon' })
  await waitForSheet(create)
  await create.getByLabel('Nom', { exact: true }).fill('Fruits')
  await create.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(create).toBeHidden()
  const category = page.getByRole('button', { name: 'Modifier Fruits' })
  const categoryId = await category.locator('../..').getAttribute('id')
  if (!categoryId) throw new Error('Rayon introuvable.')
  await expect(root).toHaveAttribute('data-saved-row', categoryId)

  await category.click()
  const edit = page.getByRole('dialog', { name: 'Modifier la catégorie' })
  await waitForSheet(edit)
  await edit.getByLabel('Nom', { exact: true }).fill('Frais')
  await root.evaluate((element) => element.removeAttribute('data-saved-row'))
  await edit.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByRole('button', { name: 'Modifier Frais' })).toBeVisible()
  await expect(root).toHaveAttribute('data-saved-row', categoryId)

  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await addItem(page, 'Poires')
  const article = page.getByRole('button', { name: 'Actions pour Poires' })
  const articleId = await article.locator('../..').getAttribute('id')
  if (!articleId) throw new Error('Article introuvable.')
  await expect(root).toHaveAttribute('data-saved-row', articleId)
  await article.click()
  await page.getByRole('button', { name: 'Modifier Poires' }).click()
  const itemForm = page.getByRole('dialog', { name: 'Modifier l’article' })
  await waitForSheet(itemForm)
  await itemForm.getByRole('combobox').selectOption({ label: 'Frais' })
  await root.evaluate((element) => element.removeAttribute('data-saved-row'))
  await itemForm.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(root).toHaveAttribute('data-saved-row', articleId)
  await expect(page.getByRole('heading', { name: 'Frais' })).toBeVisible()

  await page.getByRole('button', { name: 'Rayons', exact: true }).click()
  await page.getByRole('button', { name: 'Modifier Frais' }).click()
  await waitForSheet(edit)
  await edit.getByRole('button', { name: 'Supprimer la catégorie' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Supprimer la catégorie' }).click()
  await expect(root).toHaveAttribute('data-removed-row', categoryId)
  await expect(page.getByRole('button', { name: 'Modifier Frais' })).toBeHidden()

  await page.getByRole('button', { name: 'Liste', exact: true }).click()
  await expect(root).toHaveAttribute('data-uncategorized-motion', '1 art.')
  await article.click()
  await page.getByRole('button', { name: 'Supprimer Poires' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Supprimer', exact: true }).click()
  await expect(root).toHaveAttribute('data-removed-row', articleId)
  await expect(article).toHaveCount(0)
  for (const [name, offset] of [
    ['Courses', 14],
    ['Rayons', 14],
    ['Courses', -14],
    ['Liste', -14],
    ['Rayons', 14],
    ['Liste', -14],
  ] as const) {
    await root.evaluate((element) => {
      element.removeAttribute('data-title-motion')
      element.removeAttribute('data-content-motion')
    })
    await page.getByRole('button', { name, exact: true }).click()
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    await expect(root).toHaveAttribute('data-title-motion', `translateX(${offset}px)`)
    await expect(root).toHaveAttribute('data-content-motion', `translateX(${Math.sign(offset) * 8}px)`)
  }
})
