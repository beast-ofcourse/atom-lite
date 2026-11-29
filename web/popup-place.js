const GAP_PX = 8;

export function placeFloatingPopup(element, rect, distance = GAP_PX) {
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  const left = Math.max(
    GAP_PX,
    Math.min(rect.left, window.innerWidth - width - GAP_PX),
  );
  const above = rect.top - height - distance;
  const top =
    above >= GAP_PX
      ? above
      : Math.max(
          GAP_PX,
          Math.min(
            rect.bottom + distance,
            window.innerHeight - height - GAP_PX,
          ),
        );
  element.style.left = `${left}px`;
  element.style.top = `${top}px`;
}
