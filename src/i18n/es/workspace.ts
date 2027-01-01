import { TranslationDictionary } from '../types';

export const ES_WORKSPACE: TranslationDictionary = {
  // =========================================================================
  // Workspace Panel Titles & Short Titles (src/types/workspace.ts)
  // =========================================================================
  'Tool': 'Herramienta',
  'Sub Tool': 'Subherramienta',
  'Tool Property': 'Propiedades de la herramienta',
  'Brush Size': 'Tamaño del pincel',
  'Navigator': 'Navegador',
  'References': 'Referencias',
  '3D Studio': 'Estudio 3D',
  'Info': 'Información',
  'Color Wheel': 'Círculo cromático',
  'Color Sliders': 'Deslizadores de color',
  'Color Sets': 'Conjuntos de colores',
  'Color History': 'Historial de colores',
  'History': 'Historial',
  'Quick Access': 'Acceso rápido',
  'Auto Action': 'Acción automática',
  'Second View': 'Segunda vista',
  'View only': 'Solo vista',
  'Pan, zoom, rotate and flip independently. Draw on the main canvas.':
    'Desplaza, acerca, rota y voltea de forma independiente. Dibuja en el lienzo principal.',
  'Native drawing engine is not active.': 'El motor de dibujo nativo no está activo.',
  'Drawing from the second view is not available on this platform.':
    'No se puede dibujar desde la segunda vista en esta plataforma.',
  'Rotate Left 15°': 'Rotar a la izquierda 15°',
  'Rotate Right 15°': 'Rotar a la derecha 15°',
  'Actual Size (100%)': 'Tamaño real (100%)',
  'Fit to View': 'Ajustar a la vista',
  'Reset View': 'Restablecer vista',

  // Narrow icon-strip / tab short labels
  'panelShort::Tool': 'Herram.',
  'panelShort::Sub': 'Sub',
  'panelShort::Prop': 'Prop.',
  'panelShort::Size': 'Tamaño',
  'panelShort::Nav': 'Nav.',
  'panelShort::View 2': 'Vista 2',
  'panelShort::Refs': 'Refs.',
  'panelShort::3D': '3D',
  'panelShort::Info': 'Info',
  'panelShort::Color': 'Color',
  'panelShort::Sliders': 'Desliz.',
  'panelShort::Sets': 'Conj.',
  'panelShort::Recent': 'Reciente',
  'panelShort::Layer': 'Capa',
  'panelShort::Hist': 'Hist.',
  'panelShort::Quick': 'Rápido',
  'panelShort::Actions': 'Acciones',

  // =========================================================================
  // Workspace Presets & Command Catalog (src/types/workspace.ts, workspacePresets.ts)
  // =========================================================================
  'Aniframe Desk': 'Mesa de Aniframe',
  'Two-column toolbox, tool options above the canvas, color and layers on the right':
    'Herramientas en dos columnas, opciones sobre el lienzo y color y capas a la derecha',
  'toolGroup::Paint': 'Pintar',
  'Animate': 'Animar',
  'Default Illustration': 'Ilustración predeterminada',
  'Photoshop Studio': 'Estudio Photoshop',
  'Clip Studio': 'Clip Studio',
  'Manga Studio': 'Estudio de manga',
  'Minimalist Tablet': 'Tableta minimalista',
  'Balanced Atelier layout with brushes left & color/layers right':
    'Diseño de atelier equilibrado: pinceles a la izquierda y color/capas a la derecha',
  'Slim left tool rail, right Color/Brushes/Layers stack & top Options Bar':
    'Barra de herramientas estrecha a la izquierda, pila de Color/Pinceles/Capas a la derecha y barra de opciones arriba',
  'Classic CSP SubTool / Property / Size left + Navigator / Color / Layers right':
    'Configuración clásica de CSP: Subherramienta / Propiedades / Tamaño a la izquierda y Navegador / Color / Capas a la derecha',
  'Inking-first panels with dedicated Quick Access & Brush Size stack':
    'Paneles centrados en el entintado, con Acceso rápido y Tamaño del pincel siempre visibles',
  'Collapsed icon rails for maximum pen-display canvas space':
    'Barras de iconos plegadas para maximizar el espacio de lienzo en tableta con pantalla',

  // Command catalog labels & shortLabels
  'Flip Horizontal': 'Voltear horizontalmente',
  'Flip H': 'Voltear H',
  'Flip Vertical': 'Voltear verticalmente',
  'Flip V': 'Voltear V',
  'Value Check (Live B/W)': 'Comprobación de valores (B/N en vivo)',
  'Value': 'Valor',
  'Clear Layer': 'Borrar la capa',
  'Merge Down': 'Combinar hacia abajo',
  'Merge': 'Combinar',
  'New Layer': 'Nueva capa',
  'New Lyr': 'Nueva',
  'Duplicate Layer': 'Duplicar la capa',
  'Dup Lyr': 'Duplicar',
  'Free Transform': 'Transformación libre',
  'Transf': 'Transf.',
  'Desel': 'Deselec.',
  'Reset Zoom': 'Restablecer el zoom',
  'Fit': 'Ajustar',
  'Reset Zoom to 100%': 'Restablecer el zoom al 100%',
  '100%': '100%',
  'Reset Rotation': 'Restablecer la rotación',
  '0°': '0°',
  'Swap Colors': 'Intercambiar colores',
  'Swap': 'Intercambiar',
  'Transparent Ink': 'Tinta transparente',
  'Transp': 'Transp.',
  'Pick': 'Cuentagotas',
  'Lasso Selection': 'Selección con lazo',
  'Toggle Fullscreen': 'Alternar pantalla completa',
  'Full': 'Pantalla',
  'Focus Mode (Hide Palettes)': 'Modo de concentración (ocultar paletas)',
  'Focus': 'Enfoque',
  'Quick Brush Panel': 'Panel de pinceles rápidos',
  'Ink Black': 'Negro tinta',
  'Paper White': 'Blanco papel',
  'Favorites': 'Favoritos',

  // Workspace bundle validation (src/utils/workspacePresets.ts)
  'Workspace file is empty.': 'El archivo del espacio de trabajo está vacío.',
  'Workspace file exceeds maximum allowed size (256 KB).':
    'El archivo del espacio de trabajo supera el tamaño máximo permitido (256 KB).',
  'Workspace file is not valid JSON.': 'El archivo del espacio de trabajo no es un JSON válido.',
  'Workspace file root must be a JSON object.':
    'La raíz del archivo del espacio de trabajo debe ser un objeto JSON.',
  'Invalid workspace format identifier. Expected "{expected}".':
    'Identificador de formato del espacio de trabajo no válido. Se esperaba «{expected}».',
  'Unsupported workspace schema version: {version}. Expected version {expected}.':
    'Versión de esquema del espacio de trabajo no compatible: {version}. Se esperaba la versión {expected}.',
  'Workspace file must include a non-empty "name" string.':
    'El archivo del espacio de trabajo debe incluir una cadena «name» no vacía.',
  'Workspace file contains no valid dock or floating panels.':
    'El archivo del espacio de trabajo no contiene paneles acoplados ni flotantes válidos.',
  'Bundled "appearance" field must be an object.':
    'El campo «appearance» incluido debe ser un objeto.',
  'Invalid bundled appearance: {error}': 'Apariencia incluida no válida: {error}',

  // =========================================================================
  // Dock Workspace & Floating Panel Window (DockWorkspace.tsx, FloatingPanelWindow.tsx)
  // =========================================================================
  'Panel': 'Panel',
  'Palette Dock Options': 'Opciones de acople de la paleta',
  'Panel Options': 'Opciones del panel',
  '{title} — Drag tab to move, split side-by-side, or detach':
    '{title} — Arrastra la pestaña para moverla, dividirla en paralelo o separarla',
  '{title} — Drag tab to split or dock': '{title} — Arrastra la pestaña para dividir o acoplar',
  '{title} (Click to pop out — position locked)': '{title} (Haz clic para separar — posición bloqueada)',
  '{title} (Click to pop out, drag to move or detach)':
    '{title} (Haz clic para separar; arrastra para mover o desacoplar)',
  '{title} (Position locked)': '{title} (Posición bloqueada)',
  '{title} Floating Panel': 'Panel flotante {title}',
  'Expand {title}': 'Expandir {title}',
  'Hide {title}': 'Ocultar {title}',
  'Close {title}': 'Cerrar {title}',
  'Detach {title}': 'Separar {title}',
  'Detach Tool panel': 'Separar el panel de herramientas',
  'Detach & Float Palette': 'Separar y flotar la paleta',
  'Detach & Float Tool Panel': 'Separar y flotar el panel de herramientas',
  'Reattach {title} to dock': 'Volver a acoplar {title}',
  'Reattach to Dock': 'Volver a acoplar',
  'Expand Panel': 'Expandir panel',
  'Collapse Panel': 'Contraer panel',
  'Hide / Collapse Panel': 'Ocultar / contraer panel',
  'Close Palette': 'Cerrar paleta',
  'Close Panel': 'Cerrar panel',
  'Dismiss Popover (Esc)': 'Cerrar la ventana emergente (Esc)',
  'Collapse Dock Strip': 'Contraer la tira de acople',
  'Collapse Dock Column to Icon Strip': 'Contraer la columna de acople a tira de iconos',
  'Expand Dock Column': 'Expandir la columna de acople',
  'Expand & Pin Column': 'Expandir y fijar la columna',
  'Collapse Bottom Dock': 'Contraer el acople inferior',
  'Expand Bottom Dock': 'Expandir el acople inferior',
  'Move to Left Dock': 'Mover al acople izquierdo',
  'Move to Right Dock': 'Mover al acople derecho',
  'Move to Bottom Dock': 'Mover al acople inferior',
  'Move to New Column': 'Mover a una columna nueva',
  'Dock to Left': 'Acoplar a la izquierda',
  'Dock to Right': 'Acoplar a la derecha',
  'Dock to Bottom': 'Acoplar abajo',
  'Dock to Strip': 'Acoplar a la barra de iconos',
  'Dock Left Edge': 'Acoplar al borde izquierdo',
  'Dock Right Edge': 'Acoplar al borde derecho',
  'New Left Column': 'Nueva columna izquierda',
  'New Right Column': 'Nueva columna derecha',
  'Add as Tab': 'Añadir como pestaña',
  'Group with {title}': 'Agrupar con {title}',
  'Split Left': 'Dividir a la izquierda',
  'Split Right': 'Dividir a la derecha',
  'Split Side-by-Side Left': 'Dividir en paralelo a la izquierda',
  'Split Side-by-Side Right': 'Dividir en paralelo a la derecha',
  'Side-by-Side with Above': 'En paralelo con el de arriba',
  'Side-by-Side with Below': 'En paralelo con el de abajo',
  'Stack Above': 'Apilar encima',
  'Stack Below': 'Apilar debajo',
  'Drop to create new Left Dock column': 'Suelta para crear una columna nueva en el acople izquierdo',
  'Drop to create new Right Dock column': 'Suelta para crear una columna nueva en el acople derecho',
  'Drop to dock beneath the canvas': 'Suelta para acoplar debajo del lienzo',
  'Drag outside to float': 'Arrastra fuera para que flote',
  'Release to float': 'Suelta para que flote',
  'Drag to move or dock — Double-click to collapse/expand':
    'Arrastra para mover o acoplar — doble clic para contraer o expandir',
  'Position locked': 'Posición bloqueada',
  'Position locked — Double-click to collapse/expand':
    'Posición bloqueada — doble clic para contraer o expandir',
  'Width locked': 'Ancho bloqueado',
  'Height locked': 'Alto bloqueado',
  'Size locked': 'Tamaño bloqueado',
  'Drag to resize': 'Arrastra para cambiar el tamaño',
  'Drag to resize width': 'Arrastra para cambiar el ancho',
  'Drag to resize height': 'Arrastra para cambiar el alto',
  'Drag to resize dock column': 'Arrastra para cambiar el ancho de la columna de acople',
  'Drag to resize Bottom Dock height': 'Arrastra para cambiar el alto del acople inferior',
  'Drag to resize side-by-side palettes': 'Arrastra para cambiar el ancho de las paletas en paralelo',
  'Drag to resize stacked palettes': 'Arrastra para cambiar el alto de las paletas apiladas',

  // =========================================================================
  // Welcome Screen & Community Links (WelcomeScreen.tsx, SocialIcons.tsx)
  // =========================================================================
  'Aniframe · Free & Open Source': 'Aniframe · Gratis y de código abierto',
  'Studio Workspace': 'Espacio de trabajo del estudio',
  'Welcome back, {name}': 'Hola de nuevo, {name}',
  'Good to see you, {name}': 'Qué bueno verte, {name}',
  'Hello again, {name}': 'Hola otra vez, {name}',
  'Ready to draw, {name}?': '¿A dibujar, {name}?',
  "Let's make something, {name}": 'Creemos algo, {name}',
  'The canvas missed you, {name}': 'El lienzo te extrañaba, {name}',
  'Welcome back': 'Hola de nuevo',
  'Good to see you': 'Qué bueno verte',
  'Hello again': 'Hola otra vez',
  'Ready to draw?': '¿A dibujar?',
  "Let's make something": 'Creemos algo',
  'The canvas missed you': 'El lienzo te extrañaba',
  'Start a new canvas or open a file to begin drawing.': 'Crea un lienzo nuevo o abre un archivo para empezar a dibujar.',
  'New Canvas': 'Nuevo lienzo',
  'Open File': 'Abrir archivo',
  'Quick-Start Canvases': 'Lienzos de inicio rápido',
  'Quick-Start Sheets': 'Plantillas de inicio rápido',
  '1-click canvas': 'Lienzo en un clic',
  'Custom...': 'Personalizado...',
  'Size, DPI & mode': 'Tamaño, PPP y modo',
  'Illustration 4K': 'Ilustración 4K',
  'Manga B4': 'Manga B4',
  'Webtoon': 'Webtoon',
  'Square Study': 'Estudio cuadrado',
  'Pinned Projects': 'Proyectos fijados',
  'Recent Projects': 'Proyectos recientes',
  'Pinned': 'Fijados',
  'Pin {title}': 'Fijar {title}',
  'Unpin {title}': 'Dejar de fijar {title}',
  'Pinned "{title}"': 'Se fijó «{title}»',
  'Unpinned "{title}"': 'Se dejó de fijar «{title}»',
  'Remove {title}': 'Quitar {title}',
  'Removed "{title}"': 'Se quitó «{title}» de la lista',
  'Removed from list': 'Se quitó de la lista',
  'Deleted "{title}"': 'Se eliminó «{title}»',
  'Search projects...': 'Buscar proyectos...',
  'Search recent documents': 'Buscar en los documentos recientes',
  'Clear search': 'Borrar búsqueda',
  'Clear Filter': 'Borrar filtro',
  '{n} file': '{n} archivo',
  '{n} files': '{n} archivos',
  'Your drafting table is clear': 'Tu mesa de dibujo está despejada',
  'Pick a quick-start sheet above or open an existing .ink, .psd, or image file.':
    'Elige una plantilla de inicio rápido arriba o abre un archivo .ink, .psd o una imagen.',
  'No projects matching "{query}"': 'Ningún proyecto coincide con «{query}»',
  'Try a different filename or clear the search filter.':
    'Prueba con otro nombre de archivo o borra el filtro de búsqueda.',
  'Community and project links': 'Enlaces de la comunidad y del proyecto',
  'Community and support links': 'Enlaces de la comunidad y de soporte',
  'Issues': 'Problemas',
  'GitHub': 'GitHub',
  'GitHub Repository': 'Repositorio de GitHub',
  'Aniframe on GitHub': 'Aniframe en GitHub',
  'Website': 'Sitio web',
  'Report a bug or request a feature on GitHub': 'Informar de un error o pedir una función en GitHub',

  // =========================================================================
  // New Canvas Modal (NewCanvasModal.tsx)
  // =========================================================================
  'Close new canvas dialog': 'Cerrar el diálogo de nuevo lienzo',
  'Close (Esc)': 'Cerrar (Esc)',
  'Document Name': 'Nombre del documento',
  'Dimensions': 'Dimensiones',
  'Width ({unit})': 'Ancho ({unit})',
  'Height ({unit})': 'Alto ({unit})',
  'Aspect ratio locked': 'Relación de aspecto bloqueada',
  'Lock aspect ratio': 'Bloquear la relación de aspecto',
  'Portrait orientation': 'Orientación vertical',
  'Landscape orientation': 'Orientación horizontal',
  'Large canvas ({mp} MP) — may increase memory usage.':
    'Lienzo grande ({mp} MP): puede aumentar el uso de memoria.',
  'Resolution (DPI)': 'Resolución (PPP)',
  'Custom DPI': 'PPP personalizados',
  'Screen': 'Trama',
  'Draft': 'Borrador',
  'Print': 'Impresión',
  'Manga / Hi-Res': 'Manga / alta resolución',
  'Hi-Res': 'Alta resolución',
  'Color Mode': 'Modo de color',
  'Grayscale': 'Escala de grises',
  'Monochrome': 'Monocromo',
  'MONO': 'MONO',
  'Screentone Frequency': 'Frecuencia de tramado',
  'Pick custom background color': 'Elegir un color de fondo personalizado',
  'Custom background color picker': 'Selector de color de fondo personalizado',
  'Custom background hex color': 'Color de fondo personalizado en hexadecimal',
  'to create': 'para crear',
  'Create Canvas': 'Crear lienzo',

  // New Canvas presets, tabs & swatches
  'Illustration': 'Ilustración',
  'Manga': 'Manga',
  'Illustration & Screen': 'Ilustración y pantalla',
  'Commercial Manga & Print': 'Manga comercial e impresión',
  '--Shueisha--': '--Shueisha--',
  'Webtoon & Mobile': 'Webtoon y móvil',
  'Full HD (1080p)': 'Full HD (1080p)',
  '4K Ultra HD': '4K Ultra HD',
  'A4 Print (300 DPI)': 'A4 para impresión (300 PPP)',
  'Square (1:1)': 'Cuadrado (1:1)',
  'Classic Photo (3:2)': 'Foto clásica (3:2)',
  'Ultrawide (21:9)': 'Ultrapanorámico (21:9)',
  'Shueisha A (Shonen Jump)': 'Shueisha A (Shonen Jump)',
  'Shueisha B (Young Jump)': 'Shueisha B (Young Jump)',
  'Manga B5 Commercial': 'Manga B5 comercial',
  'Manga B5 Draft': 'Manga B5 borrador / web',
  'Webtoon Episode': 'Episodio de Webtoon',
  'Mobile Story (9:16)': 'Historia móvil (9:16)',
  'Custom Size': 'Tamaño personalizado',
  'White': 'Blanco',
  'Warm': 'Cálido',
  'Dark': 'Oscuro',
  'Black': 'Negro',

  // =========================================================================
  // Resize Canvas Modal & Overlay (ResizeCanvasModal.tsx, CanvasResizeOverlay.tsx)
  // =========================================================================
  'Resize Canvas': 'Cambiar tamaño del lienzo',
  'Apply Crop & Resize': 'Aplicar recorte y cambio de tamaño',
  'Apply Resize / Crop (Enter)': 'Aplicar cambio de tamaño / recorte (Enter)',
  'Drag to move panel · Double-click to reset position':
    'Arrastra para mover el panel · doble clic para restablecer la posición',
  'Collapse panel': 'Contraer panel',
  'Hide panel while cropping on canvas': 'Ocultar el panel mientras se recorta en el lienzo',
  'Canvas Bounds': 'Límites del lienzo',
  'Scale Content': 'Escalar contenido',
  'Crop or expand directly on canvas without distorting pixels.':
    'Recorta o amplía directamente en el lienzo sin deformar los píxeles.',
  'Resamples and scales all artwork to new dimensions.':
    'Remuestrea y escala todo el dibujo a las nuevas dimensiones.',
  'Current': 'Actual',
  'New Dimensions': 'Nuevas dimensiones',
  'Width (px)': 'Ancho (px)',
  'Height (px)': 'Alto (px)',
  'Swap Width and Height': 'Intercambiar ancho y alto',
  'Swap Width and Height (Landscape ⇄ Portrait)': 'Intercambiar ancho y alto (horizontal ⇄ vertical)',
  'Keep Aspect Ratio': 'Mantener la relación de aspecto',
  'Ratio Free': 'Relación libre',
  'Keep aspect ratio locked (Shift also locks while dragging)':
    'Mantiene bloqueada la relación de aspecto (Shift también la bloquea al arrastrar)',
  'Aspect ratio free (hold Shift while dragging handles to lock)':
    'Relación de aspecto libre (mantén Shift al arrastrar los tiradores para bloquearla)',
  'Free': 'Libre',
  'Crop Frame & Anchor': 'Marco de recorte y anclaje',
  'Custom Crop': 'Recorte personalizado',
  'Drag handles on canvas to crop or expand. Drag inside to move, or drag outside to draw a new crop.':
    'Arrastra los tiradores del lienzo para recortar o ampliar. Arrastra dentro para mover y fuera para dibujar un recorte nuevo.',
  'Crop X (px)': 'Recorte X (px)',
  'Crop Y (px)': 'Recorte Y (px)',
  'Reset crop box to current canvas dimensions': 'Restablecer el marco de recorte al tamaño actual del lienzo',
  'Reset crop frame to original canvas': 'Restablecer el marco de recorte al lienzo original',
  'Cycle crop composition guide grid': 'Cambiar la cuadrícula de composición del recorte',
  'Grid: {mode}': 'Cuadrícula: {mode}',
  'Crop guide: {mode} (click to cycle)': 'Guía de recorte: {mode} (haz clic para cambiar)',
  'Thirds': 'Tercios',
  'Golden': 'Áurea',
  'Rule of Thirds': 'Regla de los tercios',
  'Golden Ratio': 'Proporción áurea',
  'No Grid': 'Sin cuadrícula',
  'Snap crop frame to active selection bounds': 'Ajustar el marco de recorte a la selección activa',
  'Manual DPI:': 'PPP manuales:',
  'Ratio:': 'Relación:',
  'Top Center': 'Arriba centro',
  'Middle Left': 'Centro izquierda',
  'Middle Right': 'Centro derecha',
  'Bottom Center': 'Abajo centro',
  'Drag to reposition canvas frame · Double-click to apply':
    'Arrastra para recolocar el marco del lienzo · doble clic para aplicar',
  'Resample': 'Remuestrear',
  'Resize': 'Cambiar tamaño',
  'Show Panel': 'Mostrar panel',
  'Show Resize Canvas settings panel': 'Mostrar el panel de ajustes del tamaño del lienzo',
  'Hide Resize Canvas settings panel': 'Ocultar el panel de ajustes del tamaño del lienzo',

  // =========================================================================
  // Delete / Close / Confirm / First-Time Modals
  // =========================================================================
  'Delete Document': 'Eliminar documento',
  'Select action': 'Seleccionar acción',
  'Remove from Recent List': 'Quitar de la lista de recientes',
  'Removes entry from the studio. Keeps the file intact on disk.':
    'Quita la entrada del estudio, pero mantiene el archivo intacto en el disco.',
  'Permanently Delete from Disk': 'Eliminar permanentemente del disco',
  'Erases file permanently from storage. Cannot be undone.':
    'Borra el archivo del almacenamiento de forma permanente. No se puede deshacer.',
  'Cancel (Esc)': 'Cancelar (Esc)',
  'Confirm changes...': 'Confirmar cambios...',
  'Cancel close': 'Cancelar el cierre',
  'There are {count} canvases with unsaved changes.':
    'Hay {count} lienzos con cambios sin guardar.',
  'Do you want to confirm these changes before closing?':
    '¿Quieres confirmar estos cambios antes de cerrar?',
  '{name} has been changed. Do you want to save it?':
    '«{name}» ha cambiado. ¿Quieres guardarlo?',
  'Are you sure you want to close Aniframe?': '¿Seguro que quieres cerrar Aniframe?',
  "Don't show this message again": 'No volver a mostrar este mensaje',
  'Discard changes': 'Descartar cambios',
  'Do Not Save': 'No guardar',
  'Artist Profile': 'Perfil del artista',
  'Display Name': 'Nombre visible',
  'Artist': 'Artista',
  'Configures session metadata. Editable anytime in Preferences.':
    'Configura los metadatos de la sesión. Puedes editarlos en cualquier momento en Preferencias.',

  // =========================================================================
  // Crash Recovery Modal (CrashRecoveryModal.tsx)
  // =========================================================================
  'Restore Unsaved Session': 'Restaurar la sesión sin guardar',
  'WAL Protected': 'Protegido por WAL',
  'Close recovery dialog': 'Cerrar el diálogo de recuperación',
  'Aniframe detected an unexpected shutdown. Your progress can be restored from the recovery journal below.':
    'Aniframe detectó un cierre inesperado. Puedes recuperar tu progreso desde el diario de recuperación que aparece abajo.',
  'Sessions': 'Sesiones',
  'Session {n}': 'Sesión {n}',
  'Untitled Document': 'Documento sin título',
  'Document preview': 'Vista previa del documento',
  'No Snapshot Preview': 'Sin vista previa de la instantánea',
  'Canvas Size': 'Tamaño del lienzo',
  'Resolution': 'Resolución',
  'Layer Tree': 'Árbol de capas',
  '{n} Layer': '{n} capa',
  '{n} Layers': '{n} capas',
  'Terminated At': 'Hora de cierre',
  'Unknown': 'Desconocido',
  'Previous PID': 'PID anterior',
  'WAL journal entries intact': 'Las entradas del diario WAL están intactas',
  'Discard All Sessions': 'Descartar todas las sesiones',
  'Discard All Sessions ({count})': 'Descartar todas las sesiones ({count})',
  'Permanently discard all unsaved sessions': 'Descartar permanentemente todas las sesiones sin guardar',
  'Permanently discard all {count} unsaved sessions':
    'Descartar permanentemente las {count} sesiones sin guardar',
  'Discarding All...': 'Descartando todo...',
  'Discard & Start Fresh': 'Descartar y empezar de cero',
  'Discarding...': 'Descartando...',
  'Restore Session': 'Restaurar sesión',
  'Restoring Canvas...': 'Restaurando el lienzo...',
  'colorMode::color': 'Color',
  'colorMode::grayscale': 'Escala de grises',
  'colorMode::monochrome': 'Monocromo',

  // =========================================================================
  // About Modal, Update Modal, Update Toast, Changelog & Updater Service
  // =========================================================================
  'About Aniframe': 'Acerca de Aniframe',
  'Close about dialog': 'Cerrar el diálogo Acerca de',
  'Build': 'Compilación',
  'Desktop': 'Escritorio',
  'Web': 'Web',
  'License': 'Licencia',
  'Stack': 'Tecnologías',
  "What's New in v{version}": 'Novedades de la versión v{version}',
  'Updates': 'Actualizaciones',
  'Check for Aniframe updates': 'Buscar actualizaciones de Aniframe',
  'Report a Bug': 'Informar de un error',
  'Copy version info': 'Copiar la información de versión',
  'Copied': 'Copiado',
  'Copied version info': 'Se copió la información de versión',
  'Failed to copy version info': 'No se pudo copiar la información de versión',

  // Changelog headings
  'changelog::New': 'Novedades',
  'changelog::Use `Agent access` to connect a local MCP client to one new canvas or the current document over HTTP.':
    'Usa `Acceso de agentes` para conectar un cliente MCP local a un lienzo nuevo o al documento actual mediante HTTP.',
  'changelog::Export MP4 or WebM video with a separate output size and frame rate up to 60 FPS.':
    'Exporta vídeo MP4 o WebM eligiendo el tamaño de salida y la velocidad de hasta 60 FPS.',
  'changelog::Choose `New animation` on the home screen to start with the timeline open.':
    'Elige `Nueva animación` en la pantalla de inicio para empezar con la línea de tiempo abierta.',
  'changelog::Aniframe Desk keeps tools on the left and color and layers on the right.':
    'La Mesa de Aniframe sitúa las herramientas a la izquierda y el color y las capas a la derecha.',
  'changelog::Switch between Drawings and Timing to find a cel or adjust how long it stays on screen.':
    'Alterna entre Dibujos y Tiempos para buscar un cel o ajustar cuánto tiempo permanece en pantalla.',
  'changelog::Aniframe keeps its own settings and recovery files. Collaboration room codes start with `ANI-`.':
    'Aniframe guarda su propia configuración y sus archivos de recuperación. Los códigos de sala empiezan por `ANI-`.',
  'changelog::Improvements': 'Mejoras',
  'changelog::Bug Fixes': 'Correcciones de errores',
  'changelog::Other': 'Otros',
  'changelog::Added': 'Añadido',
  'changelog::Changed': 'Cambiado',
  'changelog::Fixed': 'Corregido',
  'changelog::Changes': 'Cambios',
  'changelog::Fixes': 'Correcciones',

  // Update Modal & Toast & Updater Service
  'Software Update': 'Actualización de software',
  'Version Update': 'Actualización de versión',
  'Close update modal': 'Cerrar el diálogo de actualización',
  'Checking for updates...': 'Buscando actualizaciones...',
  'Current version: v{version}': 'Versión actual: v{version}',
  'Aniframe is up to date': 'Aniframe está actualizado',
  'v{version} is the latest available version.': 'v{version} es la última versión disponible.',
  'Check Again': 'Comprobar de nuevo',
  'Release Notes': 'Notas de la versión',
  'Bug fixes and performance improvements.': 'Correcciones de errores y mejoras de rendimiento.',
  'Skip This Version': 'Omitir esta versión',
  'Later': 'Más tarde',
  'Download & Install': 'Descargar e instalar',
  'Confirm Restart Before Installing': 'Confirmar el reinicio antes de instalar',
  'Active Work Detected': 'Hay trabajo activo',
  'You have unsaved changes and an active multiplayer session — save your work before installing, because Aniframe will restart.':
    'Tienes cambios sin guardar y una sesión multijugador activa. Guarda tu trabajo antes de instalar, porque Aniframe se reiniciará.',
  'You have unsaved changes — save your work before installing, because Aniframe will restart.':
    'Tienes cambios sin guardar. Guarda tu trabajo antes de instalar, porque Aniframe se reiniciará.',
  'You have an active multiplayer session — save your work before installing, because Aniframe will restart.':
    'Tienes una sesión multijugador activa. Guarda tu trabajo antes de instalar, porque Aniframe se reiniciará.',
  'Save First': 'Guardar primero',
  'Install & Restart Anyway': 'Instalar y reiniciar de todos modos',
  'Downloading update...': 'Descargando la actualización...',
  'Installing update & restarting...': 'Instalando la actualización y reiniciando...',
  'Please keep Aniframe open until the update completes.':
    'Mantén Aniframe abierto hasta que termine la actualización.',
  'Update check failed': 'No se pudo comprobar la actualización',
  'Unable to reach the update server.': 'No se pudo conectar con el servidor de actualizaciones.',
  'Installed version: v{version}': 'Versión instalada: v{version}',
  'Retry': 'Reintentar',
  'Aniframe v{version} is ready': 'Aniframe v{version} ya está disponible',
  'Download update': 'Descargar actualización',
  'Try again': 'Intentar de nuevo',
  'Update Available': 'Actualización disponible',
  'A new version of Aniframe is ready to install':
    'Hay una nueva versión de Aniframe lista para instalar',
  'View & Install': 'Ver e instalar',
  'Dismiss update notification': 'Cerrar la notificación de actualización',
  'Dismiss notification': 'Cerrar la notificación',
  'Update v{version} is available': 'La actualización v{version} está disponible',
  'Unable to check for updates': 'No se pudo comprobar si hay actualizaciones',
  'Update check failed: {message}': 'No se pudo comprobar la actualización: {message}',
  'No pending update found. Please check for updates again.':
    'No se encontró ninguna actualización pendiente. Vuelve a comprobar si hay actualizaciones.',
  'Update installed — please restart Aniframe to apply it':
    'Actualización instalada: reinicia Aniframe para aplicarla',
  'Failed to download and install update': 'No se pudo descargar e instalar la actualización',
  'Update failed: {message}': 'La actualización falló: {message}',

  // =========================================================================
  // Focus Mode HUDs (src/components/focus/*)
  // =========================================================================
  'Focus Mode HUD Settings': 'Ajustes del HUD del modo enfoque',
  'Focus Mode HUD Options': 'Opciones del HUD del modo enfoque',
  'Focus Mode HUDs': 'HUD del modo enfoque',
  'Customize Focus Mode HUDs': 'Personalizar los HUD del modo enfoque',
  'Close Focus HUD Options': 'Cerrar las opciones del HUD de enfoque',
  'Atelier HUD': 'HUD de atelier',
  'Pure Canvas': 'Lienzo puro',
  'Tool Rail': 'Barra de herramientas',
  'Brush Sliders HUD': 'HUD de deslizadores del pincel',
  'Quick Action Dock': 'Acople de acciones rápidas',
  'Floating Color Wheel': 'Círculo cromático flotante',
  'Hide Top Header Bar': 'Ocultar la barra de encabezado superior',
  'Auto-Fade While Drawing': 'Atenuar automáticamente al dibujar',
  'Reset HUD Positions': 'Restablecer las posiciones del HUD',
  'Focus HUD positions reset': 'Se restablecieron las posiciones del HUD de enfoque',
  'Exit Focus': 'Salir del enfoque',
  'Exit Focus Mode (Tab)': 'Salir del modo de concentración (Tab)',

  // Focus Tool Rail
  'Focus Tool Rail': 'Barra de herramientas de enfoque',
  'Drag to move Tool Rail · Double-click to snap back':
    'Arrastra para mover la barra de herramientas · doble clic para volver a su sitio',
  'Brush (B)': 'Pincel (B)',
  'Eraser (E)': 'Borrador (E)',
  'Eyedropper (I)': 'Cuentagotas (I)',
  'Fill (G)': 'Rellenar (G)',
  'Gradient (Shift+G)': 'Degradado (Shift+G)',
  'Marquee (M)': 'Marco (M)',
  'Lasso (L)': 'Lazo (L)',
  'Bézier Pen (P)': 'Pluma Bézier (P)',
  'Shapes (U)': 'Formas (U)',
  'Liquify (J)': 'Licuar (J)',
  'Retouch (S)': 'Retocar (S)',
  'Transform (Ctrl+T)': 'Transformar (Ctrl+T)',
  'Primary: {color}': 'Principal: {color}',
  'Primary color swatch': 'Muestra de color principal',
  'Secondary: {color} (X to swap)': 'Secundario: {color} (X para intercambiar)',
  'Swap colors': 'Intercambiar colores',

  // Focus Brush Sliders HUD
  'Focus Brush Controls': 'Controles del pincel de enfoque',
  'Drag to move Brush Controls · Double-click to snap back':
    'Arrastra para mover los controles del pincel · doble clic para volver a su sitio',
  'Expand Brush Controls': 'Expandir los controles del pincel',
  'Collapse Brush Controls': 'Contraer los controles del pincel',
  'Brush Opacity': 'Opacidad del pincel',
  'Brush Flow': 'Flujo del pincel',
  'Flow / Ink': 'Flujo / tinta',
  'Tool Strength': 'Intensidad de la herramienta',
  'Undo (Ctrl+Z)': 'Deshacer (Ctrl+Z)',
  'Redo (Ctrl+Y)': 'Rehacer (Ctrl+Y)',
  'Brush Tool': 'Herramienta pincel',
  'Eraser Tool': 'Herramienta borrador',

  // Focus Quick Action Dock
  'Focus Quick Actions': 'Acciones rápidas de enfoque',
  'Drag to move Quick Action Dock · Double-click to recenter':
    'Arrastra para mover el acople de acciones rápidas · doble clic para recentrarlo',
  'Customize Quick Action Dock': 'Personalizar el acople de acciones rápidas',
  'Customize Focus Quick Actions': 'Personalizar las acciones rápidas de enfoque',
  'Customize Quick Actions': 'Personalizar las acciones rápidas',
  'Reset to default focus actions': 'Restablecer las acciones de enfoque predeterminadas',
  'Close customize popover': 'Cerrar la ventana de personalización',
  'Active ({count})': 'Activas ({count})',
  'Move left': 'Mover a la izquierda',
  'Move right': 'Mover a la derecha',
  'Right Side Buttons': 'Botones de la derecha',
  'Available Commands': 'Comandos disponibles',

  // Focus Floating Color Card
  'Focus Color Wheel': 'Círculo cromático de enfoque',
  'Drag to move Color Wheel · Double-click to snap back':
    'Arrastra para mover el círculo cromático · doble clic para volver a su sitio',
  'Expand Color Wheel': 'Expandir el círculo cromático',
  'Collapse Color Wheel': 'Contraer el círculo cromático',
  'Hide Floating Color Wheel': 'Ocultar el círculo cromático flotante',
  'Hide Color Wheel in Focus Mode': 'Ocultar el círculo cromático en el modo enfoque',
  'Primary Color: {color}': 'Color principal: {color}',
  'Select Primary Color': 'Seleccionar el color principal',
  'Secondary Color: {color}': 'Color secundario: {color}',
  'Select Secondary Color': 'Seleccionar el color secundario',
  'Swap Primary & Secondary Colors (X)': 'Intercambiar los colores principal y secundario (X)',
  'Pick recent color {color}': 'Elegir el color reciente {color}',

  // =========================================================================
  // Canvas Viewport HUD (CanvasViewportHud.tsx)
  // =========================================================================
  'Size {size}px': 'Tamaño {size}px',
  'Hard {value}%': 'Dureza {value}%',
  'Quick Palette': 'Paleta rápida',
  'Drop 3D model (.glb, .gltf, .obj) to load':
    'Suelta un modelo 3D (.glb, .gltf, .obj) para cargarlo',
  'Drop image to import as layer': 'Suelta una imagen para importarla como capa',
  'Drop 3D model (.glb, .gltf, .obj) or image':
    'Suelta un modelo 3D (.glb, .gltf, .obj) o una imagen',

  // =========================================================================
  // Document Lifecycle, App Close, File Dialogs, Save Manager & External Drop
  // =========================================================================
  'Failed to close window': 'No se pudo cerrar la ventana',
  'File': 'Archivo',
  'Save dialog is not available in this environment':
    'El diálogo de guardado no está disponible en este entorno',
  'Save dialog was not available': 'El diálogo de guardado no estaba disponible',
  'Export Image As': 'Exportar imagen como',
  'Aniframe & Image Files': 'Archivos de Aniframe e imágenes',
  'Aniframe Project': 'Proyecto de Aniframe',
  'Aniframe Project (*.ink)': 'Proyecto de Aniframe (*.ink)',
  'Photoshop Document with Layers': 'Documento de Photoshop con capas',
  'Photoshop Document with Layers (*.psd)': 'Documento de Photoshop con capas (*.psd)',
  'PNG Image': 'Imagen PNG',
  'PNG Image (*.png)': 'Imagen PNG (*.png)',
  'JPEG Image': 'Imagen JPEG',
  'JPEG Image (*.jpg, *.jpeg)': 'Imagen JPEG (*.jpg, *.jpeg)',
  'WebP Image': 'Imagen WebP',
  'WebP Image (*.webp)': 'Imagen WebP (*.webp)',
  'Encoding {format}...': 'Codificando en {format}...',
  'Export complete': 'Exportación completada',
  'Legacy .sora format is read-only. Save as .ink instead.':
    'El formato antiguo .sora es de solo lectura. Guarda mejor como .ink.',
  'No valid file handle or disk path to save to': 'No hay ningún identificador de archivo ni ruta de disco válidos para guardar',
  'Write permission denied for file handle': 'Permiso de escritura denegado para el identificador de archivo',

  // .ink Serialization & Parsing (inkSerialize.ts, inkParse.ts)
  'Preparing project metadata...': 'Preparando los metadatos del proyecto...',
  'Generating preview thumbnail...': 'Generando la miniatura de vista previa...',
  'Saving tiles ({done}/{total})...': 'Guardando mosaicos ({done}/{total})...',
  'Saving layer masks ({done}/{total})...': 'Guardando las máscaras de capa ({done}/{total})...',
  'Saving time-lapse frames ({done}/{total})...':
    'Guardando los fotogramas del time-lapse ({done}/{total})...',
  'Finalizing .ink archive...': 'Finalizando el archivo .ink...',
  'Saved successfully': 'Guardado correctamente',
  'Invalid .ink project: expected binary ZIP container':
    'Proyecto .ink no válido: se esperaba un contenedor ZIP binario',
  'Unpacking {label} container...': 'Desempaquetando el contenedor {label}...',
  'Unsafe archive path in {label} file: "{name}"':
    'Ruta de archivo insegura en el archivo {label}: «{name}»',
  'Invalid {label} project: missing manifest.json':
    'Proyecto {label} no válido: falta manifest.json',
  'Invalid {label} project: manifest.json exceeds size limit':
    'Proyecto {label} no válido: manifest.json supera el límite de tamaño',
  'Invalid {label} dimensions: {width}x{height}':
    'Dimensiones no válidas del proyecto {label}: {width}×{height}',
  'Invalid {label} manifest: missing layers array':
    'Manifiesto {label} no válido: falta la matriz «layers»',
  'Invalid {label} project: tile count {count} exceeds limit':
    'Proyecto {label} no válido: el número de mosaicos ({count}) supera el límite',
  'Invalid tile coordinates in {label} archive: {path}':
    'Coordenadas de mosaico no válidas en el archivo {label}: {path}',
  'Loading tiles ({done}/{total})...': 'Cargando mosaicos ({done}/{total})...',
  'Invalid {label} project: time-lapse frame count {count} exceeds limit':
    'Proyecto {label} no válido: el número de fotogramas de time-lapse ({count}) supera el límite',
  'Unsafe time-lapse frame path in {label} archive: "{path}"':
    'Ruta de fotograma de time-lapse insegura en el archivo {label}: «{path}»',
  'Invalid {label} project: time-lapse frame "{path}" exceeds 8 MB size limit':
    'Proyecto {label} no válido: el fotograma de time-lapse «{path}» supera el límite de 8 MB',
  'Loading time-lapse frames ({done}/{total})...':
    'Cargando los fotogramas del time-lapse ({done}/{total})...',
  'Project loaded': 'Proyecto cargado',

  // Document Lifecycle Manager toasts, progress & dialogs
  'layer': 'capa',
  'Kept collaborators\' changes on {count} overlapping tile(s)': 'Se conservaron los cambios de otros participantes en {count} mosaico(s) superpuestos',
  'Viewers have read-only access': 'Los espectadores tienen acceso de solo lectura',
  'Cannot delete the only raster layer': 'No se puede eliminar la única capa de mapa de bits',
  'Deleted layer "{name}"': 'Se eliminó la capa «{name}»',
  'Copied layer "{name}"': 'Se copió la capa «{name}»',
  'Clipboard is empty': 'El portapapeles está vacío',
  'Pasted into "{name}"': 'Se pegó en «{name}»',
  'Paste "{name}"': 'Pegar «{name}»',
  'Pasted "{name}" from file': 'Se pegó «{name}» desde un archivo',
  'Paste Image Failed': 'No se pudo pegar la imagen',
  'Failed to paste image from file: {error}': 'No se pudo pegar la imagen desde el archivo: {error}',
  'Switched to {name}': 'Se cambió a «{name}»',
  'Created {name}': 'Se creó «{name}»',
  'Crop / Resize Canvas ({width} × {height})': 'Recortar / cambiar tamaño del lienzo ({width} × {height})',
  'Resize Canvas ({width} × {height})': 'Cambiar tamaño del lienzo ({width} × {height})',
  'Canvas resized to {width} × {height} px': 'Lienzo redimensionado a {width} × {height} px',
  'Saved to {name}': 'Se guardó en «{name}»',
  'Saved as {name}': 'Se guardó como «{name}»',
  'Save Failed': 'No se pudo guardar',
  'Failed to save file.': 'No se pudo guardar el archivo.',
  'Exported image to {name}': 'Se exportó la imagen a «{name}»',
  'Export Failed': 'No se pudo exportar',
  'Failed to export image.': 'No se pudo exportar la imagen.',
  'Loading {name}...': 'Cargando «{name}»...',
  'Importing Brush: {name}...': 'Importando pincel: {name}...',
  'Imported brush "{name}"': 'Pincel "{name}" importado',
  'Failed to import brush file.': 'No se pudo importar el archivo de pincel.',
  'Importing Color Set: {name}...': 'Importando el conjunto de color «{name}»...',
  'Imported color set "{name}" ({count} colors)':
    'Se importó el conjunto de color «{name}» ({count} colores)',
  'Failed to import color set file.': 'No se pudo importar el archivo de conjunto de color.',
  'Importing 3D model "{name}" into 3D stage...':
    'Importando el modelo 3D «{name}» al escenario 3D...',
  'Migrating time-lapse to local storage ({count} frame)...':
    'Migrando el time-lapse al almacenamiento local ({count} fotograma)...',
  'Migrating time-lapse to local storage ({count} frames)...':
    'Migrando el time-lapse al almacenamiento local ({count} fotogramas)...',
  'Migrating time-lapse to local storage ({done}/{total})...':
    'Migrando el time-lapse al almacenamiento local ({done}/{total})...',
  'Opened {name}': 'Se abrió «{name}»',
  'Opened {name} — time-lapse resumed': 'Se abrió «{name}»: time-lapse reanudado',
  'Opened {name} — time-lapse resumed ({count} frames)':
    'Se abrió «{name}»: time-lapse reanudado ({count} fotogramas)',
  'Migrated legacy {name} (read-only) — save as .ink':
    'Se cargó el formato antiguo «{name}» (solo lectura): guarda como .ink',
  'Imported "{name}" (Notice: {notice})': 'Se importó «{name}» (aviso: {notice})',
  'Imported "{name}" with {count} CSP import notices — check inspector':
    'Se importó «{name}» con {count} avisos de importación de CSP: revisa el inspector',
  'Could Not Open File': 'No se pudo abrir el archivo',
  'Could not open "{name}".': 'No se pudo abrir «{name}».',
  'Could not switch tabs: {error}': 'No se pudo cambiar de pestaña: {error}',
  'Could not close the tab: {error}': 'No se pudo cerrar la pestaña: {error}',
  'Unsupported or corrupted file.': 'Archivo no compatible o dañado.',
  'File could not be read.': 'No se pudo leer el archivo.',
  'Permission denied to open "{title}"': 'Permiso denegado para abrir «{title}»',
  'Cannot reopen "{title}" directly — select the file to open':
    'No se puede volver a abrir «{title}» directamente: selecciona el archivo que quieres abrir',
  'Session restored from crash': 'Sesión restaurada tras el cierre inesperado',
  'Restored "{name}" ({strokes} strokes, {mutations} mutations recovered)':
    'Se restauró «{name}» ({strokes} trazos y {mutations} cambios recuperados)',
  'Recovery Failed': 'No se pudo recuperar',
  'Failed to restore crashed session.': 'No se pudo restaurar la sesión del cierre inesperado.',
  'Crashed session discarded': 'Sesión del cierre inesperado descartada',
  'Discarded all {count} crashed sessions':
    'Se descartaron las {count} sesiones del cierre inesperado',
  'Discarded {discarded} of {total} crashed sessions':
    'Se descartaron {discarded} de {total} sesiones del cierre inesperado',
  'Page reload blocked to protect unsaved artwork':
    'Recarga de página bloqueada para proteger el trabajo sin guardar',
  'Page reload is disabled in Aniframe': 'La recarga de página está deshabilitada en Aniframe',

  // External File Drop (useExternalFileDrop.ts)
  ', ': ', ',
  '{count} skipped': '{count} omitidos',
  'max {max} per drop': 'máximo {max} por arrastre',
  'Imported {count} image as layer': 'Se importó {count} imagen como capa',
  'Imported {count} image as layer ({notes})':
    'Se importó {count} imagen como capa ({notes})',
  'Imported {count} images as layers': 'Se importaron {count} imágenes como capas',
  'Imported {count} images as layers ({notes})':
    'Se importaron {count} imágenes como capas ({notes})',
  'Imported "{name}" as layer': 'Se importó «{name}» como capa',
  '3D model exceeds 250 MB limit.': 'El modelo 3D supera el límite de 250 MB.',
  'Image exceeds 100 MB limit.': 'La imagen supera el límite de 100 MB.',
  'Failed to read dropped 3D model file.': 'No se pudo leer el archivo de modelo 3D arrastrado.',
  'Failed to import dropped 3D model.': 'No se pudo importar el modelo 3D arrastrado.',
  'Failed to read dropped image file.': 'No se pudo leer el archivo de imagen arrastrado.',
  'Failed to import dropped image.': 'No se pudo importar la imagen arrastrada.',
  'Unsupported file type. Drop .glb, .gltf, .obj 3D models or PNG, JPG, WebP, GIF, BMP, SVG images.':
    'Tipo de archivo no compatible. Suelta modelos 3D .glb, .gltf u .obj, o imágenes PNG, JPG, WebP, GIF, BMP o SVG.',
  'Unsupported file type. Drop a .glb, .gltf, or .obj 3D model.':
    'Tipo de archivo no compatible. Suelta un modelo 3D .glb, .gltf u .obj.',
  'Unsupported file type. Drop PNG, JPG, WebP, GIF, BMP, or SVG images.':
    'Tipo de archivo no compatible. Suelta imágenes PNG, JPG, WebP, GIF, BMP o SVG.',

  // Contextual homonym disambiguations
  'dpiPreset::Screen': 'Para pantalla',
  'aspectRatio::Free': 'Libre',
  // Dock panel shortcuts & Focus Mode floating windows
  'Show in Focus Mode': 'Mostrar en modo enfoque',
  'Keep this window on screen while Focus Mode hides the other palettes': 'Mantiene esta ventana visible mientras el modo enfoque oculta las demás paletas',
  'Assign Shortcut...': 'Asignar atajo...',
  'Panel Shortcut': 'Atajo del panel',
  'Show/Hide Panel': 'Mostrar/ocultar panel',
  '{panel} panel hidden': 'Panel {panel} oculto',
  '{panel} panel shown': 'Panel {panel} visible',
  'Panels': 'Paneles',
  'Hide the panel, or bring it back where it was': 'Oculta el panel o lo devuelve a donde estaba',
  'Show/Hide Tool Panel': 'Mostrar/ocultar panel de herramientas',
  'Show/Hide Sub Tool Panel': 'Mostrar/ocultar panel de subherramientas',
  'Show/Hide Tool Property Panel': 'Mostrar/ocultar panel de propiedades de la herramienta',
  'Show/Hide Brush Size Panel': 'Mostrar/ocultar panel de tamaño del pincel',
  'Show/Hide Navigator Panel': 'Mostrar/ocultar panel de navegador',
  'Show/Hide References Panel': 'Mostrar/ocultar panel de referencias',
  'Show/Hide 3D Studio Panel': 'Mostrar/ocultar panel de estudio 3D',
  'Show/Hide Info Panel': 'Mostrar/ocultar panel de información',
  'Show/Hide Color Wheel Panel': 'Mostrar/ocultar panel de círculo cromático',
  'Show/Hide Color Sliders Panel': 'Mostrar/ocultar panel de deslizadores de color',
  'Show/Hide Color Sets Panel': 'Mostrar/ocultar panel de conjuntos de colores',
  'Show/Hide Color History Panel': 'Mostrar/ocultar panel de historial de colores',
  'Show/Hide Layer Panel': 'Mostrar/ocultar panel de capas',
  'Show/Hide History Panel': 'Mostrar/ocultar panel de historial',
  'Show/Hide Quick Access Panel': 'Mostrar/ocultar panel de acceso rápido',
  'Show/Hide Auto Action Panel': 'Mostrar/ocultar panel de acciones automáticas',
  'Menus': 'Menús',
  'Cmds': 'Com.',
  'Command': 'Comando',
  'No shortcuts. Click Edit to add menus, panels, tools, commands, brushes, or colors.': 'No hay accesos directos. Haz clic en Editar para añadir menús, paneles, herramientas, comandos, pinceles o colores.',
  'Search menus, panels, tools...': 'Buscar menús, paneles, herramientas...',
  'Clear Search': 'Borrar búsqueda',
  'No matching items': 'No hay elementos coincidentes',
  'No menu commands available': 'No hay comandos de menú disponibles',
  'Retouch / Blend': 'Retoque / Fusión',
  'Pen / Vector': 'Pluma / Vector',
  'Symm': 'Sim.',
  'View Mirror is active — click to reset view flip': 'El reflejo de la vista está activo. Haz clic para restablecer el volteo',
  'Flip H+V': 'Voltear H+V',
  'Live Value Check (B/W) is active — click or press Shift+Y to return to Color': 'La comprobación de valores (B/N) está activa. Haz clic o pulsa Shift+Y para volver al color',
  'Toggle Symmetry Ruler': 'Activar/desactivar regla de simetría',
  'Symmetry Ruler: ON ({mode}) — Click to disable': 'Regla de simetría: activada ({mode}). Haz clic para desactivarla',
  'Quadrant': 'Cuadrantes',
  'Kaleidoscope': 'Caleidoscopio',

  // Aniframe home screen, About and theme
  'Your animations': 'Tus animaciones',
  'New animation': 'Nueva animación',
  'New drawing': 'Nuevo dibujo',
  'Start at a size': 'Empezar con un tamaño',
  'Full HD video': 'Vídeo Full HD',
  'Vertical video': 'Vídeo vertical',
  'Square video': 'Vídeo cuadrado',
  'Nothing here yet': 'Aún no hay nada',
  'Start a new animation, or open an .ink, .psd, .clip or image file. Your recent files appear here.':
    'Crea una animación nueva o abre un archivo .ink, .psd, .clip o de imagen. Tus archivos recientes aparecerán aquí.',
  'Draw by hand. Bring your drawings to life one frame at a time.':
    'Dibuja a mano y da vida a tus dibujos fotograma a fotograma.',
  'A free, open-source app for drawing and frame-by-frame animation. It opens PSD and Clip Studio files, loads .sut brushes, and lets people draw together on the same canvas.':
    'Una aplicación gratuita y de código abierto para dibujar y animar fotograma a fotograma. Abre archivos PSD y de Clip Studio, carga pinceles .sut y permite dibujar en grupo en el mismo lienzo.',
  'No account and no tracking. Your work stays on your computer.':
    'Sin cuenta ni rastreo. Tu trabajo se queda en tu ordenador.',
  'Based on': 'Basado en',
  '© 2026 Aniframe contributors and Sora. Provided as-is, with no warranty.':
    '© 2026 Colaboradores de Aniframe y Sora. Se ofrece tal cual, sin garantía.',
  'Version {version}': 'Versión {version}',
  'Neutral mid-grey panels and a lighter desk, so the colors in your art look true':
    'Paneles de gris medio neutro y una mesa más clara, para que los colores de tu obra se vean fieles',
  'The yellow of animation correction paper':
    'El amarillo del papel de corrección de animación',
  'Your AI agent is exporting an animation': 'Tu agente de IA está exportando una animación',
  'Cancel export': 'Cancelar la exportación',
  'Collapse action steps': 'Contraer pasos de la acción',
  'Expand action steps': 'Expandir pasos de la acción',
  'Open a document to play auto actions': 'Abre un documento para reproducir acciones automáticas',
  'Playing auto action...': 'Reproduciendo acción automática...',
  'Record at least one step before playing': 'Graba al menos un paso antes de reproducir',
  'Delete Auto Action': 'Eliminar acción automática',
  'Delete "{name}" and its {count} recorded steps? This cannot be undone.':
    '¿Eliminar «{name}» y sus {count} pasos grabados? Esta acción no se puede deshacer.',
  'Toggle step "{label}"': 'Activar o desactivar el paso «{label}»',
  'Dismiss error': 'Cerrar error',
  'Search library...': 'Buscar...',
  'Favourites only': 'Solo favoritos',
  'Import Library (.inklib)': 'Importar biblioteca (.inklib)',
  'Export visible set (.inklib)': 'Exportar conjunto visible (.inklib)',
  'Aniframe Library': 'Biblioteca de Aniframe',
  'Export Library': 'Exportar biblioteca',
  'Exported {name}': 'Exportado {name}',
  'Templates': 'Plantillas',
  'Images': 'Imágenes',
  'Brush Tips': 'Puntas de pincel',
  'Save Layers': 'Guardar capas',
  'Add Image': 'Añadir imagen',
  'Link Tip': 'Vincular punta',
  'Scale to fit': 'Escalar para ajustar',
  'Link a tip from Tip Library (no copy stored):': 'Vincular una punta de la biblioteca de puntas (sin copiar):',
  'Unfiled': 'Sin carpeta',
  'Folder name': 'Nombre de la carpeta',
  'Delete Folder': 'Eliminar carpeta',
  'Delete folder "{name}"? Its items will stay in Unfiled.':
    '¿Eliminar la carpeta «{name}»? Sus elementos permanecerán en Sin carpeta.',
  'Delete Library Item': 'Eliminar elemento de la biblioteca',
  'Delete "{name}" from Library? You can undo this during this session.':
    '¿Eliminar «{name}» de la biblioteca? Puedes deshacerlo durante esta sesión.',
  'Deleted "{name}"': 'Se eliminó «{name}»',
  'Saved "{name}" to Library': 'Se guardó «{name}» en la biblioteca',
  'Added {n} image(s) to Library': 'Se añadieron {n} imagen(es) a la biblioteca',
  'Imported {n} item(s) to Library': 'Se importaron {n} elemento(s) a la biblioteca',
  'Inserted "{name}"': 'Se insertó «{name}»',
  'Placed "{name}" as a layer': 'Se colocó «{name}» como capa',
  'Applied "{name}" as repeating fill texture': 'Se aplicó «{name}» como textura de relleno repetida',
  'Applied brush tip "{name}"': 'Se aplicó la punta de pincel «{name}»',
  'Could not save layer template.': 'No se pudo guardar la plantilla de capas.',
  'Could not import image.': 'No se pudo importar la imagen.',
  'Could not import library file.': 'No se pudo importar el archivo de biblioteca.',
  'Could not export library.': 'No se pudo exportar la biblioteca.',
  'Could not create folder.': 'No se pudo crear la carpeta.',
  'Could not insert layer template.': 'No se pudo insertar la plantilla de capas.',
  'Could not place image on layer.': 'No se pudo colocar la imagen en la capa.',
  'Could not apply fill texture.': 'No se pudo aplicar la textura de relleno.',
  'Loading library...': 'Cargando biblioteca...',
  'No library items match your filter.': 'Ningún elemento de la biblioteca coincide con el filtro.',
  'Save selected layers, add images, or link brush tips to build your local library.':
    'Guarda capas seleccionadas, añade imágenes o vincula puntas de pincel para crear tu biblioteca local.',
  'Toggle Favourite': 'Alternar favorito',
  'Export item': 'Exportar elemento',
  'Picture': 'Imagen',
  'Missing tip': 'Punta ausente',
  'Edit tags': 'Editar etiquetas',
  'tag1, tag2': 'etiqueta1, etiqueta2',
  'Insert': 'Insertar',
  'Place Layer': 'Colocar capa',
  'Fill Texture': 'Textura de relleno',
  'Use Tip': 'Usar punta',
  'items': 'elementos',
  'Your library is empty.': 'Tu biblioteca está vacía.',
  'Clear filters': 'Borrar filtros',
  'Rename item': 'Renombrar elemento',
  'Rename folder': 'Renombrar carpeta',
  'Import warnings': 'Avisos de importación',
  'Start fresh index': 'Iniciar un índice nuevo',
  'Keep the damaged index file renamed beside it and start a fresh empty library index? Your saved asset files stay in the library folder.':
    '¿Conservar el archivo de índice dañado con otro nombre junto al nuevo y empezar una biblioteca vacía? Tus archivos guardados permanecerán en la carpeta de la biblioteca.',
  'Started a fresh library index. The damaged index was kept renamed beside it.':
    'Se inició un índice de biblioteca nuevo. El índice dañado se conservó renombrado al lado.',
  'Could not reset library index.': 'No se pudo restablecer el índice de la biblioteca.',
  'Imported {n} item(s) to Library ({skipped} skipped — see warnings)':
    'Se importaron {n} elemento(s) a la biblioteca ({skipped} omitidos — consulta los avisos)',
  'Could not rename folder.': 'No se pudo renombrar la carpeta.',
  'Could not rename item.': 'No se pudo renombrar el elemento.',
  'Could not delete folder.': 'No se pudo eliminar la carpeta.',
  'Could not delete library item.': 'No se pudo eliminar el elemento de la biblioteca.',
  'Could not restore library item.': 'No se pudo restaurar el elemento de la biblioteca.',
  'Could not update tags.': 'No se pudieron actualizar las etiquetas.',
  'Could not link brush tip.': 'No se pudo vincular la punta de pincel.',
  'The library index file is damaged and could not be read. Your existing files were left untouched.':
    'El archivo de índice de la biblioteca está dañado y no se pudo leer. Tus archivos existentes no se modificaron.',
  'This library was saved by a newer version of Aniframe (format v{version}). Update Aniframe to open it; your files were left untouched.':
    'Esta biblioteca se guardó con una versión más reciente de Aniframe (formato v{version}). Actualiza Aniframe para abrirla; tus archivos no se modificaron.',
  'Could not read the library folder. Your existing files were left untouched.':
    'No se pudo leer la carpeta de la biblioteca. Tus archivos existentes no se modificaron.',
  'Library could not be loaded, so saving is paused to protect your files. Try again or start a fresh index.':
    'No se pudo cargar la biblioteca, así que el guardado está en pausa para proteger tus archivos. Reintenta o inicia un índice nuevo.',
  'Failed to load library.': 'No se pudo cargar la biblioteca.',
  'A fresh library index can only be started when the existing index file is damaged.':
    'Solo se puede iniciar un índice nuevo cuando el archivo de índice actual está dañado.',
  'Library supports at most {max} folders.': 'La biblioteca admite como máximo {max} carpetas.',
  'Library is full ({max} items). Delete unused items first.':
    'La biblioteca está llena ({max} elementos). Elimina primero elementos sin usar.',
  'Open a document first to save a layer template.':
    'Abre primero un documento para guardar una plantilla de capas.',
  'The image file is empty. Nothing was changed.':
    'El archivo de imagen está vacío. No se cambió nada.',
  'Image exceeds the 32 MB library item limit. Nothing was changed.':
    'La imagen supera el límite de 32 MB por elemento. No se cambió nada.',
  'Invalid brush tip link.': 'Enlace de punta de pincel no válido.',
  'Layer template not found.': 'No se encontró la plantilla de capas.',
  'Open a document first to insert a layer template.':
    'Abre primero un documento para insertar una plantilla de capas.',
  'The template data file is missing from the library folder. Nothing was changed.':
    'Falta el archivo de datos de la plantilla en la carpeta de la biblioteca. No se cambió nada.',
  'Library image not found.': 'No se encontró la imagen de la biblioteca.',
  'Open a document first to place an image.': 'Abre primero un documento para colocar una imagen.',
  'The image file is missing from the library folder. Nothing was changed.':
    'Falta el archivo de imagen en la carpeta de la biblioteca. No se cambió nada.',
  'Open a document first to apply a repeating fill texture.':
    'Abre primero un documento para aplicar una textura de relleno repetida.',
  'Brush tip link not found.': 'No se encontró el enlace de la punta de pincel.',
  'Importing {count} item(s) would exceed the {max}-item library limit. Nothing was changed.':
    'Importar {count} elemento(s) superaría el límite de {max} elementos de la biblioteca. No se cambió nada.',
  'Invalid library asset ID.': 'ID de recurso de biblioteca no válido.',
  'Library item exceeds the per-item size limit.':
    'El elemento de biblioteca supera el límite de tamaño por elemento.',
  'Library storage quota limit exceeded. Delete unused items to free space.':
    'Se superó la cuota de almacenamiento de la biblioteca. Elimina elementos sin usar para liberar espacio.',
  'Invalid base64 payload.': 'Datos base64 no válidos.',
  'File is too small to be a valid PNG, JPEG, or WebP image.':
    'El archivo es demasiado pequeño para ser una imagen PNG, JPEG o WebP válida.',
  'JPEG image header is malformed or missing dimensions.':
    'La cabecera de la imagen JPEG está dañada o le faltan las dimensiones.',
  'WebP image header is malformed or unsupported.':
    'La cabecera de la imagen WebP está dañada o no es compatible.',
  'Unsupported image format. Only PNG, JPEG, and WebP images are supported.':
    'Formato de imagen no compatible. Solo se admiten imágenes PNG, JPEG y WebP.',
  'Layer "{name}" ({w}×{h}) exceeds the library raster size limit (max {maxDim} px side, {maxMp} MP). Trim or split it before saving.':
    'La capa «{name}» ({w}×{h}) supera el límite de píxeles de la biblioteca (máx. {maxDim} px por lado, {maxMp} MP). Recórtala o divídela antes de guardar.',
  'Image dimensions ({w}×{h}) exceed the {max} px safety limit.':
    'Las dimensiones de la imagen ({w}×{h}) superan el límite de seguridad de {max} px.',
  'Imported library file exceeds the decompressed size limit.':
    'El archivo de biblioteca importado supera el límite de tamaño descomprimido.',
  'Template layer data exceeds the decompressed size limit.':
    'Los datos de capa de la plantilla superan el límite de tamaño descomprimido.',
  'Layer "{name}" has invalid {field} data.':
    'La capa «{name}» contiene datos de {field} no válidos.',
  'Layer "{name}" has too many vector points to import safely.':
    'La capa «{name}» tiene demasiados puntos vectoriales para importarla de forma segura.',
  'Layer "{name}" has {count} vector strokes (limit {max}). Split it across layers before saving.':
    'La capa «{name}» tiene {count} trazos vectoriales (límite {max}). Divídela en varias capas antes de guardar.',
  'Layer "{name}" has {count} comic frames (limit {max}). Split it across layers before saving.':
    'La capa «{name}» tiene {count} viñetas de cómic (límite {max}). Divídela en varias capas antes de guardar.',
  'Layer "{name}" has invalid raster coordinates or data.':
    'La capa «{name}» tiene coordenadas o datos de mapa de bits no válidos.',
  'Layer "{name}" pixels exceed the library size limit.':
    'Los píxeles de la capa «{name}» superan el límite de tamaño de la biblioteca.',
  'Layer "{name}" pixel byte length does not match its dimensions.':
    'El tamaño en bytes de los píxeles de la capa «{name}» no coincide con sus dimensiones.',
  'Layer "{name}" has invalid mask data.': 'La capa «{name}» tiene datos de máscara no válidos.',
  'Layer "{name}" mask exceeds the library size limit.':
    'La máscara de la capa «{name}» supera el límite de tamaño de la biblioteca.',
  'Layer "{name}" mask byte length does not match its dimensions.':
    'El tamaño en bytes de la máscara de la capa «{name}» no coincide con sus dimensiones.',
  'Layer template payload is missing or invalid.':
    'Faltan los datos de la plantilla de capas o no son válidos.',
  'Invalid layer template payload kind.': 'Tipo de datos de plantilla de capas no válido.',
  'Unsupported layer template version ({version}).':
    'Versión de plantilla de capas no compatible ({version}).',
  'Layer template contains no layers.': 'La plantilla de capas no contiene capas.',
  'Layer template exceeds the {max}-layer limit.':
    'La plantilla de capas supera el límite de {max} capas.',
  'Layer template contains no valid layers.':
    'La plantilla de capas no contiene capas válidas.',
  'Select at least one library item to export.':
    'Selecciona al menos un elemento de la biblioteca para exportar.',
  'Cannot export {count} items at once (limit {max}). Filter by folder or tag to export smaller sets.':
    'No se pueden exportar {count} elementos a la vez (límite {max}). Filtra por carpeta o etiqueta para exportar lotes más pequeños.',
  'Export exceeds the {max} MB bundle limit. Export fewer items at once.':
    'La exportación supera el límite de paquete de {max} MB. Exporta menos elementos a la vez.',
  'Could not export because data files are missing for: {names}. Nothing was exported.':
    'No se pudo exportar porque faltan archivos de datos para: {names}. No se exportó nada.',
  'The library file is empty. Nothing was changed.':
    'El archivo de biblioteca está vacío. No se cambió nada.',
  'The library file exceeds the 64 MB import limit. Nothing was changed.':
    'El archivo de biblioteca supera el límite de importación de 64 MB. No se cambió nada.',
  'Could not read this library file (corrupted or unsupported format). Nothing was changed.':
    'No se pudo leer este archivo de biblioteca (formato dañado o no compatible). No se cambió nada.',
  'Invalid library bundle structure. Nothing was changed.':
    'Estructura del paquete de biblioteca no válida. No se cambió nada.',
  'This file is not an Aniframe library bundle (.inklib). Nothing was changed.':
    'Este archivo no es un paquete de biblioteca de Aniframe (.inklib). No se cambió nada.',
  'Unsupported library bundle version ({version}). Update Aniframe to import it. Nothing was changed.':
    'Versión de paquete de biblioteca no compatible ({version}). Actualiza Aniframe para importarlo. No se cambió nada.',
  'This library bundle contains no items. Nothing was changed.':
    'Este paquete de biblioteca no contiene elementos. No se cambió nada.',
  'This bundle contains more than {max} items. Split it into smaller sets. Nothing was changed.':
    'Este paquete contiene más de {max} elementos. Divídelo en conjuntos más pequeños. No se cambió nada.',
  'Skipped malformed item #{index}.': 'Se omitió el elemento dañado #{index}.',
  'Skipped item #{index} with unsupported type.':
    'Se omitió el elemento #{index} por tener un tipo no compatible.',
  'Skipped brush tip "{name}" (invalid tip link).':
    'Se omitió la punta de pincel «{name}» (enlace no válido).',
  'Skipped template "{name}" (exceeds size limit).':
    'Se omitió la plantilla «{name}» (supera el límite de tamaño).',
  'Skipped image "{name}" (missing image bytes).':
    'Se omitió la imagen «{name}» (faltan los bytes de la imagen).',
  'Skipped image "{name}" (exceeds size limit).':
    'Se omitió la imagen «{name}» (supera el límite de tamaño).',
  'Skipped "{name}": {reason}': 'Se omitió «{name}»: {reason}',
  'invalid data': 'datos no válidos',
  'No valid items were found in this library bundle. Nothing was changed.':
    'No se encontraron elementos válidos en este paquete de biblioteca. No se cambió nada.',
  'Select at least one non-background layer or folder to save as a template.':
    'Selecciona al menos una capa o carpeta (que no sea el fondo) para guardarla como plantilla.',
  'A layer template can hold at most {max} layers.':
    'Una plantilla de capas puede contener como máximo {max} capas.',
  'Canvas dimensions ({w}×{h}) exceed the {max} px library limit.':
    'Las dimensiones del lienzo ({w}×{h}) superan el límite de {max} px de la biblioteca.',
  'This layer template exceeds the 32 MB per-item limit. Try saving fewer layers.':
    'Esta plantilla de capas supera el límite de 32 MB por elemento. Prueba a guardar menos capas.',
  'The native drawing engine is not ready. Nothing was changed.':
    'El motor de dibujo nativo no está listo. No se cambió nada.',
  'Select a drawing layer first to apply a repeating fill texture.':
    'Selecciona primero una capa de dibujo para aplicar una textura de relleno repetida.',
  'The linked brush tip is no longer in the Tip Library. Nothing was changed.':
    'La punta de pincel vinculada ya no está en la biblioteca de puntas. No se cambió nada.',
  'Draw in Second View is unavailable on this platform or while the native drawing engine is inactive.':
    'Dibujar en la segunda vista no está disponible en esta plataforma o mientras el motor nativo de dibujo esté inactivo.',
  'Select a brush or eraser tool to draw in Second View. Drag to pan.':
    'Selecciona un pincel o borrador para dibujar en la segunda vista. Arrastra para desplazar.',
  'Draw directly here with brush or eraser. Hold Space or use middle-click to pan.':
    'Dibuja directamente aquí con pincel o borrador. Mantén Espacio o usa el botón central para desplazar.',
  'Recently Closed': 'Cerrados recientemente',
  'Recently Closed...': 'Cerrados recientemente...',
  'No recently closed canvases': 'No hay lienzos cerrados recientemente',
  'Kept for 7 days': 'Se guardan 7 días',
  'Unsaved canvases you close are kept for 7 days, then deleted.': 'Los lienzos sin guardar que cierres se conservan 7 días y después se eliminan.',
  'Closed At': 'Cerrado',
  'Permanently discard every closed canvas': 'Descartar definitivamente todos los lienzos cerrados',
  'Discard All': 'Descartar todo',
  'Closed canvas discarded': 'Lienzo cerrado descartado',
  'What you do not save stays under File > Recently Closed for 7 days.': 'Lo que no guardes queda 7 días en Archivo > Cerrados recientemente.',
  'Could not keep your unsaved work, so nothing was closed. Save your canvases or free disk space, then try again.': 'No se pudo conservar tu trabajo sin guardar, así que no se cerró nada. Guarda los lienzos o libera espacio en disco y vuelve a intentarlo.',
  'Could not keep your unsaved work, so the tab stays open. Save the canvas or free disk space, then try again. ({error})': 'No se pudo conservar tu trabajo sin guardar, así que la pestaña sigue abierta. Guarda el lienzo o libera espacio en disco y vuelve a intentarlo. ({error})',
  'Pin to Light Table': 'Fijar en la mesa de luz',
  'Remove from light table': 'Quitar de la mesa de luz',
  'Clear light table': 'Vaciar la mesa de luz',
};
