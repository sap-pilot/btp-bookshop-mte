import { createApp, reactive, ref, computed } from "https://unpkg.com/vue@3/dist/vue.esm-browser.prod.js"
import cds from './cap.js'

const { GET, POST } = cds.connect.to ('/rest/browse')
const admin = cds.connect.to ('/rest/admin') // AdminService, requires role 'admin'
const $ = s => document.querySelector (s)

createApp ({ setup() {

  const stars = [ '☆☆☆☆☆', '★☆☆☆☆', '★★☆☆☆', '★★★☆☆', '★★★★☆', '★★★★★' ]
  const books = ref([]), details = ref()
  const order = reactive({ quantity:1 })
  const user = ref(), userDialog = ref()
  const local = computed (() => user.value?.origin === 'mocked')
  const userLabel = computed (() => {
    const u = user.value; if (!u) return ''
    return `${u.email || u.id}${u.origin ? ` (${u.origin})` : ''}`
  })

  // Current user incl. identity provider, see srv/user-service.cds
  cds.connect.to ('/rest/user') .GET ('me()') .then (u => user.value = u) .catch (e => console.warn ('user info not available:', e.message))

  // ---------------------------------------------------------------------------
  // Inventory management (admins only)
  // ---------------------------------------------------------------------------
  const LOW_STOCK = 5
  const FIELDS = ['title', 'author_ID', 'genre_ID', 'stock', 'price', 'currency_code']
  const view = ref('shop')
  const isAdmin = computed (() => !!user.value?.roles?.includes('admin'))
  const newDraft = () => ({ title: '', author_ID: undefined, genre_ID: null, stock: 10, price: 10, currency_code: 'EUR' })
  const inv = reactive({ rows: [], authors: [], genres: [], currencies: [], filter: '', lowOnly: false, msg: '', msgClass: '', draft: newDraft() })

  const toRow = b => { const r = { ...b, price: Number(b.price), error: '', saving: false }; r._orig = pick(r); return r }
  const pick = r => Object.fromEntries (FIELDS.map (f => [f, r[f] ?? null]))
  const changes = r => Object.fromEntries (FIELDS.filter (f => (r[f] ?? null) !== r._orig[f]).map (f => [f, r[f] ?? null]))
  const isDirty = r => Object.keys (changes(r)).length > 0
  const say = (msg, ok = true) => { inv.msg = msg; inv.msgClass = ok ? 'succeeded' : 'failed' }
  const authorName = id => inv.authors.find (a => a.ID === id)?.name ?? ''

  const filteredRows = computed (() => {
    const f = inv.filter.trim().toLowerCase()
    return inv.rows.filter (r => (!inv.lowOnly || r.stock < LOW_STOCK) &&
      (!f || r.title?.toLowerCase().includes(f) || authorName(r.author_ID).toLowerCase().includes(f)))
  })

  async function loadInventory() {
    try {
      const [rows, authors, genres, currencies] = await Promise.all ([
        admin.GET (`Books?$select=${['ID', ...FIELDS]}&$orderby=ID`),
        admin.GET (`Authors?$select=ID,name&$orderby=name`),
        admin.GET (`Genres?$select=ID,name&$orderby=name`),
        admin.GET (`Currencies?$select=code&$orderby=code`),
      ])
      Object.assign (inv, { rows: rows.map(toRow), authors, genres, currencies })
      say (`Loaded ${rows.length} books`)
    } catch (e) { say (e.message, false) }
  }

  /** Refresh the shop list (and the selected book) after inventory changes */
  const refreshShop = async () => {
    books.value = await GET (`ListOfBooks`)
    if (details.value) {
      const fresh = await GET (`Books/${details.value.ID}?$select=stock`).catch(() => undefined)
      if (fresh) details.value.stock = fresh.stock; else details.value = undefined
    }
  }

  async function saveRow (r) {
    r.error = ''; r.saving = true
    try {
      const saved = await admin.PATCH (`Books/${r.ID}`, changes(r))
      Object.assign (r, { price: Number(saved.price ?? r.price) }); r._orig = pick(r)
      say (`Saved "${r.title}"`)
      refreshShop()
    } catch (e) { r.error = e.message; say (`Could not save book #${r.ID}`, false) }
    finally { r.saving = false }
  }

  return { books, details, order, stars, user, userDialog, userLabel, local,
    view, isAdmin, inv, filteredRows, LOW_STOCK, isDirty, loadInventory, saveRow,

    openInventory() { view.value = 'inventory'; if (!inv.rows.length) loadInventory() },

    resetRow (r) { Object.assign (r, r._orig); r.error = '' },

    async restock (r, n) {
      if (isDirty(r)) return say (`Save or discard the changes of "${r.title}" first`, false)
      r.stock = (r.stock ?? 0) + n
      await saveRow(r)
    },

    async deleteRow (r) {
      if (!confirm (`Delete book #${r.ID} "${r.title}"?`)) return
      try {
        await admin.DELETE (`Books/${r.ID}`)
        inv.rows = inv.rows.filter (x => x !== r)
        say (`Deleted "${r.title}"`)
        refreshShop()
      } catch (e) { r.error = e.message; say (`Could not delete book #${r.ID}`, false) }
    },

    async addBook() {
      const d = inv.draft; d.error = ''
      if (!d.title?.trim() || !d.author_ID) return d.error = 'Title and author are required'
      try {
        const created = await admin.POST (`Books`, pick(d))
        inv.rows.push (toRow ({ ...pick(d), ...created }))
        say (`Added "${d.title}" as #${created.ID}`)
        inv.draft = newDraft()
        refreshShop()
      } catch (e) { d.error = e.message }
    },

    showUser() { userDialog.value.showModal() },

    /** Central logout via approuter (ends approuter + XSUAA/IdP session); switch=true goes straight back to login */
    logoff (switchUser) {
      location.href = '/do/logout' + (switchUser ? '?switch=1' : '')
    },

    async fetch (terms) {
      let q = `ListOfBooks`
      if (terms) q += `?$search=${terms}`
      books.value = await GET(q)
    },

    async inspect (index) {
      const {ID} = details.value = books.value [index]
      let { descr, stock } = await GET `Books/${ID}?$select=descr,stock`
      details.value.descr = descr
      details.value.stock = stock
      setTimeout (()=> $('form > input').focus(), 11) // focus input field after rendering
      order.succeeded = order.failed = undefined // reset messages displayed before
    },

    async submitOrder() {
      order.succeeded = order.failed = undefined // reset messages displayed before
      try {
        const { ID:book } = details.value, { quantity } = order
        const { stock } = await POST (`submitOrder`, { book, quantity })
        order.succeeded = `Successfully ordered ${quantity} item(s).`
        details.value.stock = stock
      } catch (e) {
        order.failed = e.message
        throw e
      }
    },
  }

}}) .mount('#app') .fetch() // initially fill list of books
$('#app input[type=text]')?.focus()
