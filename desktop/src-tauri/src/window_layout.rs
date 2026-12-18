//! Compute placement in physical pixels on the current display. Only the
//! previous normal size in logical units and the maximize flag are persisted.
use crate::storage::WindowState;
use tauri::{PhysicalPosition, PhysicalSize};

pub struct Layout {
    pub origin: PhysicalPosition<i32>,
    pub size: PhysicalSize<u32>,
    pub reduced_minimum: Option<PhysicalSize<u32>>,
}

pub fn placement(
    saved: WindowState,
    origin: PhysicalPosition<i32>,
    work: PhysicalSize<u32>,
    frame: PhysicalSize<u32>,
    scale: f64,
) -> Option<Layout> {
    if !saved.valid() || !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let axis = |start: i32, work: u32, frame: u32, wanted: u32, minimum: u32| {
        let available = work.checked_sub(frame)?;
        if available == 0 {
            return None;
        }
        let minimum = (f64::from(minimum) * scale).ceil() as u32;
        let margin = (32.0 * scale).round() as u32;
        // Leave a small margin where possible, then sacrifice the margin
        // before relaxing the configured minimum on a very small screen.
        let lower = minimum.min(available);
        let upper = available.saturating_sub(margin).max(lower);
        let size = ((f64::from(wanted) * scale).round() as u32).clamp(lower, upper);
        let position = start.checked_add(i32::try_from((available - size) / 2).ok()?)?;
        Some((position, size, lower, minimum > available))
    };
    let (x, width, min_width, narrow) = axis(
        origin.x,
        work.width,
        frame.width,
        saved.width,
        WindowState::MIN_WIDTH,
    )?;
    let (y, height, min_height, short) = axis(
        origin.y,
        work.height,
        frame.height,
        saved.height,
        WindowState::MIN_HEIGHT,
    )?;
    Some(Layout {
        origin: PhysicalPosition::new(x, y),
        size: PhysicalSize::new(width, height),
        reduced_minimum: (narrow || short).then(|| PhysicalSize::new(min_width, min_height)),
    })
}

/// Remember resize events without writing to disk during dragging. Closing
/// while maximized must preserve the size used before maximization.
pub fn observe(saved: &mut WindowState, size: PhysicalSize<u32>, scale: f64, maximized: bool) {
    if !scale.is_finite() || scale <= 0.0 || size.width == 0 || size.height == 0 {
        return;
    }
    saved.maximized = maximized;
    if !maximized {
        let logical = size.to_logical::<u32>(scale);
        let current = WindowState {
            width: logical.width,
            height: logical.height,
            maximized,
        };
        if current.valid() {
            *saved = current;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn centers_inside_a_secondary_work_area_with_negative_origin_and_dpi() {
        let layout = placement(
            WindowState {
                width: 960,
                height: 600,
                maximized: false,
            },
            PhysicalPosition::new(-2480, -160),
            PhysicalSize::new(2480, 1400),
            PhysicalSize::new(20, 56),
            1.5,
        )
        .unwrap();
        assert_eq!(layout.size, PhysicalSize::new(1440, 900));
        assert_eq!(layout.origin, PhysicalPosition::new(-1970, 62));
        assert!(layout.reduced_minimum.is_none());
    }

    #[test]
    fn oversized_restore_keeps_frame_visible_and_respects_reserved_desktop_space() {
        let layout = placement(
            WindowState {
                width: 8192,
                height: 4320,
                maximized: false,
            },
            PhysicalPosition::new(48, 72),
            PhysicalSize::new(1552, 828),
            PhysicalSize::new(16, 44),
            1.25,
        )
        .unwrap();
        assert_eq!(layout.size, PhysicalSize::new(1496, 744));
        assert_eq!(layout.origin, PhysicalPosition::new(68, 92));
        assert!(layout.reduced_minimum.is_none());
    }

    #[test]
    fn smaller_displays_relax_only_the_unattainable_minimum() {
        let layout = placement(
            WindowState::default(),
            PhysicalPosition::new(0, 32),
            PhysicalSize::new(1280, 680),
            PhysicalSize::new(16, 48),
            1.5,
        )
        .unwrap();
        assert_eq!(layout.reduced_minimum, Some(PhysicalSize::new(1080, 632)));
        assert_eq!(layout.size, PhysicalSize::new(1216, 632));
        assert_eq!(layout.origin, PhysicalPosition::new(24, 32));
    }

    #[test]
    fn unusable_work_area_or_dpi_keeps_platform_defaults() {
        let layout = |scale, height| {
            placement(
                WindowState::default(),
                PhysicalPosition::new(0, 0),
                PhysicalSize::new(1024, height),
                PhysicalSize::new(16, 48),
                scale,
            )
        };
        for scale in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert!(layout(scale, 768).is_none());
        }
        assert!(layout(1.0, 48).is_none());
        assert!(layout(1.0, 20).is_none());
    }

    #[test]
    fn maximization_and_tiny_resize_do_not_replace_the_last_normal_size() {
        let mut saved = WindowState::default();
        observe(&mut saved, PhysicalSize::new(1590, 975), 1.5, false);
        observe(&mut saved, PhysicalSize::new(2400, 1500), 1.5, true);
        observe(&mut saved, PhysicalSize::new(0, 0), 1.5, false);
        assert_eq!(
            saved,
            WindowState {
                width: 1060,
                height: 650,
                maximized: true
            }
        );
        observe(&mut saved, PhysicalSize::new(600, 420), 1.0, false);
        assert_eq!(
            saved,
            WindowState {
                width: 1060,
                height: 650,
                maximized: false
            }
        );
    }
}
