from contextlib import contextmanager
import ctypes


_foundation = ctypes.CDLL('/System/Library/Frameworks/Foundation.framework/Foundation')
_runtime = ctypes.CDLL('/usr/lib/libobjc.A.dylib')
_runtime.objc_getClass.argtypes = [ctypes.c_char_p]
_runtime.objc_getClass.restype = ctypes.c_void_p
_runtime.sel_registerName.argtypes = [ctypes.c_char_p]
_runtime.sel_registerName.restype = ctypes.c_void_p

_pool_class = _runtime.objc_getClass(b'NSAutoreleasePool')
_new = _runtime.sel_registerName(b'new')
_drain = _runtime.sel_registerName(b'drain')
_message = ('objc_msgSend', _runtime)
_create_pool = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(_message)
_drain_pool = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p)(_message)


@contextmanager
def autorelease_pool():
    pool = _create_pool(_pool_class, _new)
    if not pool:
        raise RuntimeError('Could not create a Cocoa autorelease pool')
    try:
        yield
    finally:
        _drain_pool(pool, _drain)


def scope_model_temporaries(model):
    """Drain Cocoa objects on the inference thread between frame steps."""
    propagate = model.propagate_in_video
    accept = model.accept_frame

    def scoped_propagation(*args, **kwargs):
        frames = propagate(*args, **kwargs)
        try:
            while True:
                with autorelease_pool():
                    try:
                        frame = next(frames)
                    except StopIteration:
                        return
                yield frame
        finally:
            with autorelease_pool():
                frames.close()

    def scoped_accept(*args, **kwargs):
        with autorelease_pool():
            return accept(*args, **kwargs)

    model.propagate_in_video = scoped_propagation
    model.accept_frame = scoped_accept
