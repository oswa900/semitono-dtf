# Semitono

Convierte imágenes en semitonos listos para imprimir en DTF. Quita el fondo, ajusta la trama y exporta un PNG transparente al tamaño real, con los ppp guardados dentro del archivo. Todo ocurre en el navegador.

## Uso

Abre `index.html` en el navegador. Carga una imagen con **Abrir imagen**, arrastrándola a la ventana o pegándola con `Ctrl+V`. Ajusta los controles del panel y pulsa **Descargar PNG para DTF**.

## Qué hace cada sección

**Impresión.** Pones el ancho del diseño en cm y la resolución (200, 300 o 360 ppp); el alto sale de la proporción de la imagen. **Recortar al diseño** quita los márgenes vacíos para que el ancho mida el diseño y no el lienzo. También puedes girar y voltear (útil para el espejo).

**Fondo.**
- *Por color:* detecta solo el color del borde, o lo eliges con el **Gotero** (`G`). La tolerancia es ajustable. Con *Solo lo que toca el borde* encendido, se conserva ese color dentro del diseño; apagado, también se quita en huecos de letras.
- *Persona (IA):* recorta personas con MODNet (Apache 2.0) dentro del navegador. La primera vez descarga un modelo de 26 MB; la imagen no sale de tu equipo. Necesita internet solo para esa descarga.
- *Contraer borde* quita el halo del fondo viejo y *Suavizar borde* evita orillas dentadas.

**Trama.**
- Puntos, cuadros, líneas o rombos.
- La lineatura (lpi) y el ángulo son ajustables.
- **Punto mínimo** elimina los puntos demasiado chicos, que en DTF no se transfieren o se desprenden con el lavado. El panel avisa si el punto más chico queda por debajo de 0.15 mm.
- **Sólido desde** convierte en tinta sólida las zonas casi llenas.
- Cada punto cubre exactamente el porcentaje de su celda que pide el tono, sin solaparse con los vecinos.

**Tono.** Eliges si el punto grande va en las luces o en las sombras. En *Según prenda*, en una prenda oscura las sombras se vuelven transparentes y deja ver la tela. Incluye brillo, contraste, gamma y **Auto**, que estira los tonos del diseño (sin contar el fondo quitado).

**Tinta.** Los puntos pueden llevar el color de la imagen (con saturación ajustable) o una sola tinta.

**Desvanecer.** Los puntos se achican hacia los bordes del diseño o hacia abajo, el efecto de desgaste típico en playeras.

**Prenda.** El color de la tela solo afecta la vista previa, la maqueta y el modo *Según prenda*. **Ver la transparencia** muestra lo que realmente lleva el PNG.

**Exportar.**
- **Descargar PNG para DTF:** fondo transparente, al tamaño en px que corresponde a los cm y ppp elegidos, con el bloque `pHYs` para que el RIP lo abra a la medida correcta.
- **Descargar maqueta sobre la prenda:** una imagen para enseñar al cliente.

## Atajos

| Tecla | Acción |
|---|---|
| `O` | Abrir imagen |
| `G` | Gotero para el color del fondo (`Esc` cancela) |
| `Espacio` (mantener) | Ver el original |
| `D` | Dividir la vista entre original y semitono |
| `R` | Girar 90° |
| `+` `−` `0` | Zoom y ajustar a la vista (también `Ctrl` + rueda) |
| `Ctrl+Z` / `Ctrl+Shift+Z` | Deshacer y rehacer |

## Límites

- La IA reconoce personas. Para logos, dibujos o fotos de producto sobre un fondo liso, *Por color* suele ser más preciso. Para recortar cualquier objeto con IA haría falta un modelo de cientos de MB, que conviene más en un programa local.
- El navegador maneja bien hasta unos 100 megapíxeles. Un diseño de 50 cm a 300 ppp mide unos 5900 × 7000 px.

## Archivos

- `index.html`: estructura de la interfaz
- `styles.css`: estilos, con tema claro y oscuro según el sistema
- `app.js`: máscara del fondo, tono, trama, vista previa y exportación
- `sample.js`: imagen de ejemplo embebida (Johannes Vermeer, *La joven de la perla*, c. 1665, dominio público, vía Wikimedia Commons)
