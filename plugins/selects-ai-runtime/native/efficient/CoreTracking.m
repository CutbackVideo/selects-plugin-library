// MLModel can retain an input after prediction and release it on a dispatch
// queue. Never attach Python buffers or a Python finalizer to MLFeatureValue.
#import <CoreML/CoreML.h>
#import <Foundation/Foundation.h>

typedef struct {
    const char *name;
    float *data;
    size_t count;
    int rank;
    int dimensions[4];
} Tensor;

static MLMultiArray *packed(const Tensor *t) {
    if (t->rank < 1 || t->rank > 4 || !t->data) return nil;
    NSMutableArray *shape = [NSMutableArray array], *strides = [NSMutableArray array];
    size_t n = 1;
    for (int i = t->rank - 1; i >= 0; --i) {
        int d = t->dimensions[i];
        if (d < 1 || n > t->count / d) return nil;
        [shape insertObject:@(d) atIndex:0];
        [strides insertObject:@(n) atIndex:0];
        n *= d;
    }
    if (n != t->count) return nil;
    return [[MLMultiArray alloc] initWithShape:shape dataType:MLMultiArrayDataTypeFloat32 strides:strides];
}

void *tracker_open(const char *path, int units) {
    @autoreleasepool {
        @try {
            MLModelConfiguration *config = [MLModelConfiguration new];
            config.computeUnits = units;
            NSError *error = nil;
            NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path]];
            MLModel *model = [MLModel modelWithContentsOfURL:url configuration:config error:&error];
            if (!model) return NULL;
            return (__bridge_retained void *)model;
        } @catch (NSException *exception) {
            return NULL;
        }
    }
}

void tracker_close(void *model) {
    @autoreleasepool {
        if (model) CFRelease(model);
    }
}

int tracker_predict(void *handle, const Tensor *inputs, int ni, const Tensor *outputs, int no) {
    @autoreleasepool {
        @try {
            MLModel *model = (__bridge MLModel *)handle;
            NSMutableDictionary *values = [NSMutableDictionary dictionaryWithCapacity:ni];
            for (int i = 0; i < ni; i++) {
                MLMultiArray *a = packed(&inputs[i]);
                if (!a) return 1;
                memcpy(a.dataPointer, inputs[i].data, inputs[i].count * sizeof(float));
                values[@(inputs[i].name)] = [MLFeatureValue featureValueWithMultiArray:a];
            }
            NSError *error = nil;
            MLDictionaryFeatureProvider *features =
                [[MLDictionaryFeatureProvider alloc] initWithDictionary:values error:&error];
            if (!features) return 2;
            id<MLFeatureProvider> result = [model predictionFromFeatures:features error:&error];
            if (!result) return 3;
            for (int i = 0; i < no; i++) {
                MLMultiArray *src = [result featureValueForName:@(outputs[i].name)].multiArrayValue;
                MLMultiArray *a = packed(&outputs[i]);
                if (!src || ![src.shape isEqualToArray:a.shape]) return 4;
                [src transferToMultiArray:a];
                memcpy(outputs[i].data, a.dataPointer, outputs[i].count * sizeof(float));
            }
            return 0;
        } @catch (NSException *exception) {
            return 5;
        }
    }
}
