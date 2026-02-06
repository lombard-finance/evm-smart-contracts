pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ISmartAccountRegistry} from "../interfaces/ISmartAccountsRegistry.sol";

/**
 * @dev Collection of functions related to array types.
 */
library UtxoArrays {
    /**
     * @dev Sort an array of UTXOs (in memory) following the provided comparator function.
     *
     * This function sorter array of indexes of input UTXO array.
     *
     * NOTE: this function's cost is `O(n · log(n))` in average and `O(n²)` in the worst case, with n the length of the
     * array. Using it in view functions that are executed through `eth_call` is safe, but one should be very careful
     * when executing this as part of a transaction. If the array being sorted is too large, the sort operation may
     * consume more gas than is available in a block, leading to potential DoS.
     */
    function sort(
        ISmartAccountRegistry.UTXO[] memory array,
        function(
            ISmartAccountRegistry.UTXO memory,
            ISmartAccountRegistry.UTXO memory
        ) view returns (bool) comp
    ) internal view returns (uint256[] memory) {
        uint256[] memory indexArray = new uint256[](array.length);
        for (uint256 i; i < array.length; i++) {
            indexArray[i] = i;
        }
        _quickSort(_begin(indexArray), _end(indexArray), array, comp);
        return indexArray;
    }

    /**
     * @dev Performs a quick sort of a segment of memory. The segment sorted starts at `begin` (inclusive), and stops
     * at end (exclusive). Sorting follows the `comp` comparator.
     *
     * Invariant: `begin <= end`. This is the case when initially called by {sort} and is preserved in subcalls.
     *
     * IMPORTANT: Memory locations between `begin` and `end` are not validated/zeroed. This function should
     * be used only if the limits are within a memory array.
     */
    function _quickSort(
        uint256 begin,
        uint256 end,
        ISmartAccountRegistry.UTXO[] memory array,
        function(
            ISmartAccountRegistry.UTXO memory,
            ISmartAccountRegistry.UTXO memory
        ) view returns (bool) comp
    ) private view {
        unchecked {
            if (end - begin < 0x40) return;

            // Use first element as pivot
            uint256 pivot = _mload(begin);
            // Position where the pivot should be at the end of the loop
            uint256 pos = begin;

            for (uint256 it = begin + 0x20; it < end; it += 0x20) {
                if (comp(array[_mload(it)], array[pivot])) {
                    // If the value stored at the iterator's position comes before the pivot, we increment the
                    // position of the pivot and move the value there.
                    pos += 0x20;
                    _swap(pos, it);
                }
            }

            _swap(begin, pos); // Swap pivot into place
            _quickSort(begin, pos, array, comp); // Sort the left side of the pivot
            _quickSort(pos + 0x20, end, array, comp); // Sort the right side of the pivot
        }
    }

    /**
     * @dev Pointer to the memory location of the first element of `array`.
     */
    function _begin(uint256[] memory array) private pure returns (uint256 ptr) {
        assembly ("memory-safe") {
            ptr := add(array, 0x20)
        }
    }

    /**
     * @dev Pointer to the memory location of the first memory word (32bytes) after `array`. This is the memory word
     * that comes just after the last element of the array.
     */
    function _end(uint256[] memory array) private pure returns (uint256 ptr) {
        unchecked {
            return _begin(array) + array.length * 0x20;
        }
    }

    /**
     * @dev Load memory word (as a uint256) at location `ptr`.
     */
    function _mload(uint256 ptr) private pure returns (uint256 value) {
        assembly {
            value := mload(ptr)
        }
    }

    /**
     * @dev Swaps the elements memory location `ptr1` and `ptr2`.
     */
    function _swap(uint256 ptr1, uint256 ptr2) private pure {
        assembly {
            let value1 := mload(ptr1)
            let value2 := mload(ptr2)
            mstore(ptr1, value2)
            mstore(ptr2, value1)
        }
    }
}

library BytesArrays {
    function Same(
        bytes storage arr1,
        bytes memory arr2
    ) internal view returns (bool same) {
        if (arr1.length != arr2.length) {
            return false;
        }
        for (uint256 i; i < arr1.length; i++) {
            if (arr1[i] != arr2[i]) {
                return false;
            }
        }
        return true;
    }
}
